/**
 * Filtered Microsoft 365 restore: search and restore in one call, per user account —
 * "restore what Megan deleted from her Inbox last week" without shuttling item ids
 * between search_snapshot_data and restore_snapshot_items.
 *
 * Adopted from the KART MCP server (`BOHR/bohr`, `restore_m365_mailbox` /
 * `restore_m365_onedrive_data`): the date-window normalization, the paginated filtered
 * search with a runaway-page cap, the o365 tree knowledge (Calendar/Contacts/Tasks are
 * top-level siblings of Outlook; a folderless mailbox restore sweeps ONLY Inbox and
 * never Deleted Items), the warnings-not-errors contract for missing users and zero
 * matches, and snapshot grouping with size-capped job batching. Everything from the
 * matched items onward is the existing `restoreSnapshotItems`, so the verified restore
 * rules (DeltaAppend / Restore / InPlace), restorability checks and audit come with it.
 *
 * Semantics that differ from the pure search tool, deliberately:
 *  - The time window matches the moment the backup registered the item's change
 *    (`updated`) — for a tombstone, its deletion — as the KART ticket specifies. It is
 *    applied in code: `range(date:...)` only matches items carrying a `date` meta
 *    (emails), and never matches OneDrive files.
 *  - UPN misses and zero matches are per-user warnings; one missing user never blocks
 *    the rest of a multi-user restore and never flips the call to failed. Only unbounded
 *    sweeps (match caps exceeded) refuse the write.
 *  - Deleted matches restore from the snapshot BEFORE their deletion was recorded,
 *    re-read alive there; live matches restore from the browse snapshot.
 */
import { getBSearch } from '../../api/bsearch-api.js';
import { getConnectors } from '../../api/connectors-api.js';
import { getFullyEncodedURI } from '../../helpers/url.helper.js';
import { makeRequest } from '../../helpers/make-request.helper.js';
import { unMaskNodeName } from '../../helpers/encode.helper.js';
import { logRestoreAudit, RestoreAuditError, restoreAuditOutcomeOf } from './restore-audit.helper.js';
import { fetchLatestSnaptime, restoreSnapshotItems, scheduledJobsOf } from './restore-tools.helper.js';
import { resolveO365Connector, snapshotRange, unmaskBackupPath } from './restore-sharepoint.helper.js';
import {
    ITEM_ID_PATH_OFFSET,
    M365_DOCLIB_CONTENT_NODE,
    M365_DOCLIBS_NODE,
    M365_FILTERED_JOB_MAX_BYTES,
    M365_FILTERED_JOB_MAX_ITEMS,
    M365_FILTERED_MAX_ITEMS,
    M365_FILTERED_MAX_PAGES,
    M365_FILTERED_PAGE_SIZE,
    M365_MAILBOX_DEFAULT_FOLDER,
    M365_ONEDRIVE_NODE,
    M365_ONEDRIVE_RESTORABLE_UDTS,
    M365_OUTLOOK_NODE,
    M365_UPN_META_KEY,
    M365_USER_UDT,
    M365_USERS_ROOT,
    MAX_REPORTED_CANDIDATES,
    MAX_USER_CANDIDATES
} from './restore.constants.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import type { IBSearchParams, IFilteringParams } from '../../api/api-types/bsearch-api.js';
import type { IRestoreItemInput, ISnapshotVersion } from './restore.interfaces.js';
import type { z } from 'zod';
import type {
    RestoreM365MailboxRequestSchema,
    RestoreM365OnedriveRequestSchema
} from '../../utils/schemas/requests/restore.schemas.js';

type TMailboxParams = z.infer<typeof RestoreM365MailboxRequestSchema>;
type TOnedriveParams = z.infer<typeof RestoreM365OnedriveRequestSchema>;

/** The bsearch entry shape the resolution works with (normalized by `getBSearch`). */
interface IM365Entry {
    id: string;
    name: string;
    deleted?: boolean | string;
    updated?: string;
    meta: {
        udt?: string;
        dname?: string;
        upn?: string;
        mail?: string;
        displayname?: string;
        subject?: string;
        size?: string;
        [key: string]: string | undefined;
    };
}

/** One resolved user account. */
interface IM365User {
    input: string;
    entry: IM365Entry;
    /** id-derived masked path of the user node — the exact retry handle. */
    path: string;
    upn?: string;
    displayName?: string;
}

/** One matched item, before its restore snapshot is worked out. */
interface IM365Match {
    user: IM365User;
    entry: IM365Entry;
    path: string;
    deleted: boolean;
}

/** A match whose restore snapshot resolved, ready to be grouped into a job. */
interface IM365Target extends IM365Match {
    snaptime: string;
    /** The item as it exists (alive) at that snapshot — what the job restores. */
    item: IRestoreItemInput;
}

interface IDateWindow {
    from?: Date;
    to?: Date;
}

interface IM365Job {
    jobId: string;
    snapshotId: string;
    snapshotTimestamp: string;
    itemCount: number;
    paths: string[];
}

/* ------------------------------------------------------------------------- *
 * Pure helpers (exported for scripts/restore-smoke.mjs).
 * ------------------------------------------------------------------------- */

/**
 * KART's `resolveDateWindow`: either an explicit `startTime`/`endTime` pair (each side
 * optional), or `lookbackDays` counting back from `endTime`-or-now. The two forms mix
 * only through `endTime`; `lookbackDays` + `startTime` is refused by the schema.
 */
export const resolveDateWindow = (
    params: { startTime?: string; endTime?: string; lookbackDays?: number; },
    now: Date = new Date()
): { window: IDateWindow; problem?: string; } => {
    const to = params.endTime ? new Date(params.endTime) : undefined;

    if (params.lookbackDays) {
        const end = to ?? now;

        return {
            window: {
                from: new Date(end.getTime() - params.lookbackDays * 24 * 60 * 60 * 1000),
                ...to ? { to } : {}
            }
        };
    }

    const from = params.startTime ? new Date(params.startTime) : undefined;

    if (from && to && from.getTime() > to.getTime()) {
        return { window: {}, problem: `startTime ${params.startTime} is after endTime ${params.endTime}.` };
    }

    return { window: { ...from ? { from } : {}, ...to ? { to } : {} } };
};

/** Whether an entry's `updated` timestamp falls inside the (possibly open-ended) window. */
export const isInWindow = (updated: string | undefined, window: IDateWindow): boolean => {
    if (!window.from && !window.to) {
        return true;
    }

    if (!updated) {
        return false;
    }

    const at = new Date(updated).getTime();

    return !(window.from && at < window.from.getTime()) && !(window.to && at > window.to.getTime());
};

/** A folder reference split into raw (unmasked) segments; slashes and blanks tolerated. */
export const splitScopeRef = (ref: string): string[] =>
    ref.split('/').map(segment => segment.trim()).filter(Boolean);

/**
 * KART's size-capped job batching: one job carries one snapshot, and within a snapshot
 * the selection splits whenever the next item would push a batch past the count or byte
 * cap (a single oversized item still ships alone — it can never fit better).
 */
export const chunkRestoreBatches = <T>(
    targets: T[],
    keyOf: (target: T) => string,
    sizeOf: (target: T) => number,
    maxItems: number,
    maxBytes: number
): T[][] => {
    const groups = [...targets.reduce((map, target) => {
        map.set(keyOf(target), [...map.get(keyOf(target)) ?? [], target]);

        return map;
    }, new Map<string, T[]>()).values()];

    const chunks: T[][] = [];

    for (const group of groups) {
        let chunk: T[] = [];
        let bytes = 0;

        for (const target of group) {
            const size = sizeOf(target);

            if (chunk.length && (chunk.length >= maxItems || bytes + size > maxBytes)) {
                chunks.push(chunk);
                chunk = [];
                bytes = 0;
            }
            chunk.push(target);
            bytes += size;
        }

        if (chunk.length) {
            chunks.push(chunk);
        }
    }

    return chunks;
};

/* ------------------------------------------------------------------------- *
 * Lookups
 * ------------------------------------------------------------------------- */

const searchM365 = async (
    authConfig: IAuthConfig,
    deviceId: string,
    params: Pick<IBSearchParams, 'pathRoot' | 'itemName' | 'searchTerms' | 'enableNameSearch' | 'count' | 'recursive' | 'startIndex'>,
    snaptime: string,
    filter?: IFilteringParams
) => {
    const { requestConfig, applyDataCallback } = getBSearch(
        authConfig.keepitGuid,
        { device: deviceId, snaptime, ...params },
        filter
    );

    const response = await makeRequest(requestConfig, authConfig, applyDataCallback);

    return {
        entries: response.results.entry as unknown as IM365Entry[],
        hasMorePages: response.pagination.hasMorePages,
        nextOffset: response.pagination.nextOffset
    };
};

const pathOf = (entry: IM365Entry) => entry.id.slice(ITEM_ID_PATH_OFFSET);

const isLive = (entry: IM365Entry) => entry.deleted !== true;

const listChildren = async (
    authConfig: IAuthConfig,
    deviceId: string,
    parentPath: string,
    snaptime: string
): Promise<IM365Entry[]> => {
    const { entries } = await searchM365(
        authConfig,
        deviceId,
        { pathRoot: getFullyEncodedURI(parentPath), count: M365_FILTERED_PAGE_SIZE },
        snaptime
    );

    return entries;
};

/**
 * Walks `segments` down from `basePath`, matching each raw folder name against the
 * children case-insensitively (live nodes win over tombstones of the same name).
 */
const descendPath = async (
    authConfig: IAuthConfig,
    deviceId: string,
    basePath: string,
    segments: string[],
    snaptime: string
): Promise<{ path?: string; problem?: string; }> => {
    let current = basePath;

    for (const segment of segments) {
        const children = await listChildren(authConfig, deviceId, current, snaptime);
        const named = children.filter(child => child.name.toLowerCase() === segment.toLowerCase());
        const hit = named.find(isLive) ?? named[0];

        if (!hit) {
            return {
                problem: `folder "${segment}" was not found under ${unmaskBackupPath(current)} `
                    + `(folders there: ${children.map(child => child.name).join(', ') || 'none'})`
            };
        }
        current = pathOf(hit);
    }

    return { path: current };
};

/**
 * Resolves one account reference — a UPN, a display name, or an exact `/Users/...`
 * backup path. The indexed `upn` filter is exact but case-sensitive, so a miss falls
 * back to the name search (dname tokens, case-insensitive), which is accepted when it is
 * unambiguous and otherwise reported as candidates. Tombstoned users are found too.
 */
const resolveM365User = async (
    authConfig: IAuthConfig,
    deviceId: string,
    input: string,
    snaptime: string
): Promise<{ user?: IM365User; candidates?: IM365Entry[]; }> => {
    const trimmed = input.trim();
    const toUser = (entry: IM365Entry): IM365User => ({
        input,
        entry,
        path: pathOf(entry),
        upn: entry.meta[M365_UPN_META_KEY],
        displayName: entry.meta.displayname
    });

    if (trimmed.startsWith(`${M365_USERS_ROOT}/`)) {
        const segments = trimmed.replace(/\/+$/, '').split('/');
        const leaf = segments.pop() ?? '';
        const { entries } = await searchM365(
            authConfig,
            deviceId,
            {
                pathRoot: getFullyEncodedURI(segments.join('/')),
                itemName: getFullyEncodedURI(unMaskNodeName(leaf)),
                count: 1
            },
            snaptime,
            { filterType: 'filterAnd', AND: [`udt=${M365_USER_UDT}`], OR: [] }
        );

        return entries.length === 1 ? { user: toUser(entries[0]) } : {};
    }

    const byUpn = await searchM365(
        authConfig,
        deviceId,
        { pathRoot: M365_USERS_ROOT, count: MAX_USER_CANDIDATES },
        snaptime,
        { filterType: 'filterAnd', AND: [`${M365_UPN_META_KEY}=${trimmed},udt=${M365_USER_UDT}`], OR: [] }
    );

    if (byUpn.entries.length === 1) {
        return { user: toUser(byUpn.entries[0]) };
    }

    if (byUpn.entries.length > 1) {
        return { candidates: byUpn.entries };
    }

    // Case-insensitive rescue: search the display-name tokens (for a UPN, its local
    // part), then accept only an unambiguous account. A whole-string case-insensitive
    // match on upn/mail/displayname narrows several token hits down to one.
    const tokens = trimmed.includes('@') ? trimmed.split('@')[0] : trimmed;
    const { entries: byName } = await searchM365(
        authConfig,
        deviceId,
        {
            pathRoot: M365_USERS_ROOT,
            enableNameSearch: 1,
            searchTerms: getFullyEncodedURI(tokens),
            count: MAX_USER_CANDIDATES
        },
        snaptime,
        { filterType: 'filterAnd', AND: [`udt=${M365_USER_UDT}`], OR: [] }
    );

    if (!byName.length) {
        return {};
    }

    const lowered = trimmed.toLowerCase();
    const exact = byName.filter(entry =>
        [entry.meta[M365_UPN_META_KEY], entry.meta.mail, entry.meta.displayname, entry.meta.dname]
            .some(value => value?.toLowerCase() === lowered));

    if (exact.length === 1) {
        return { user: toUser(exact[0]) };
    }

    return byName.length === 1 ? { user: toUser(byName[0]) } : { candidates: byName };
};

/**
 * Mailbox folder scope. The first segment is matched against the user's top-level
 * containers (Outlook, Calendar, Contacts, Tasks, In-Place Archive — the verified tree);
 * a plain mail-folder name ("Inbox", "Sent Items", "Deleted Items") implicitly starts
 * under Outlook, exactly as a customer means it.
 */
const resolveMailboxScope = async (
    authConfig: IAuthConfig,
    deviceId: string,
    user: IM365User,
    folderRef: string | undefined,
    snaptime: string
): Promise<{ path?: string; problem?: string; }> => {
    const segments = splitScopeRef(folderRef ?? M365_MAILBOX_DEFAULT_FOLDER);

    if (!segments.length) {
        segments.push(M365_MAILBOX_DEFAULT_FOLDER);
    }

    const containers = await listChildren(authConfig, deviceId, user.path, snaptime);
    const topLevel = containers.find(child => child.name.toLowerCase() === segments[0].toLowerCase());

    if (topLevel) {
        return descendPath(authConfig, deviceId, pathOf(topLevel), segments.slice(1), snaptime);
    }

    const outlook = containers.find(child => child.name === M365_OUTLOOK_NODE);

    if (!outlook) {
        return { problem: 'no Outlook (mailbox) data is backed up for this account' };
    }

    return descendPath(authConfig, deviceId, pathOf(outlook), segments, snaptime);
};

/**
 * OneDrive folder scope. Data lives under `OneDriveSP/DocLibs/<Library>/Content/...`;
 * the caller's folder starts with a library name, or falls into the only library when
 * just one exists ("Documents/Reports" and "Reports" both work on a standard OneDrive).
 */
const resolveOneDriveScope = async (
    authConfig: IAuthConfig,
    deviceId: string,
    user: IM365User,
    folderRef: string | undefined,
    snaptime: string
): Promise<{ path?: string; problem?: string; }> => {
    const containers = await listChildren(authConfig, deviceId, user.path, snaptime);
    const oneDrive = containers.find(child => child.name === M365_ONEDRIVE_NODE);

    if (!oneDrive) {
        return { problem: 'no OneDrive data is backed up for this account' };
    }

    const docLibsStep = await descendPath(authConfig, deviceId, pathOf(oneDrive), [M365_DOCLIBS_NODE], snaptime);

    if (!docLibsStep.path) {
        return { problem: docLibsStep.problem };
    }

    if (!folderRef) {
        return { path: docLibsStep.path };
    }

    const segments = splitScopeRef(folderRef);
    const libraries = (await listChildren(authConfig, deviceId, docLibsStep.path, snaptime)).filter(isLive);
    let library = libraries.find(lib => lib.name.toLowerCase() === segments[0].toLowerCase());
    let rest = segments.slice(1);

    if (!library && libraries.length === 1) {
        library = libraries[0];
        rest = segments;
    }

    if (!library) {
        return {
            problem: `folder "${segments[0]}" does not name a document library `
                + `(libraries: ${libraries.map(lib => lib.name).join(', ') || 'none'})`
        };
    }

    return descendPath(authConfig, deviceId, pathOf(library), [M365_DOCLIB_CONTENT_NODE, ...rest], snaptime);
};

/* ------------------------------------------------------------------------- *
 * The filtered sweep (KART's `searchItems`, on our bsearch machinery)
 * ------------------------------------------------------------------------- */

interface ISweepOptions {
    searchTerm?: string;
    deletedOnly?: boolean;
    window: IDateWindow;
    /** When set, matches outside these udts are dropped (OneDrive system/permission nodes). */
    udtAllowList?: readonly number[];
}

/**
 * Sweeps every match under `scopePath` with automatic pagination and a runaway-page
 * cap. `truncated` means the cap cut the sweep short — the caller must refuse a real
 * restore rather than quietly restore a subset.
 */
const sweepMatches = async (
    authConfig: IAuthConfig,
    deviceId: string,
    scopePath: string,
    options: ISweepOptions,
    snaptime: string
): Promise<{ entries: IM365Entry[]; truncated: boolean; }> => {
    const filter: IFilteringParams = {
        filterType: 'filterAnd',
        AND: [`!sys,${options.deletedOnly ? 'deleted' : '!deleted'}`],
        OR: []
    };
    const collected = new Map<string, IM365Entry>();
    let startIndex = 0;
    let truncated = false;

    for (let page = 0; page < M365_FILTERED_MAX_PAGES; page += 1) {
        const { entries, hasMorePages, nextOffset } = await searchM365(
            authConfig,
            deviceId,
            {
                pathRoot: getFullyEncodedURI(scopePath),
                recursive: 1,
                count: M365_FILTERED_PAGE_SIZE,
                ...startIndex ? { startIndex } : {},
                ...options.searchTerm
                    ? { enableNameSearch: 1, searchTerms: getFullyEncodedURI(options.searchTerm) }
                    : {}
            },
            snaptime,
            filter
        );

        entries.forEach(entry => collected.set(entry.id, entry));

        if (!hasMorePages || nextOffset === undefined) {
            break;
        }
        startIndex = nextOffset;
        truncated = page === M365_FILTERED_MAX_PAGES - 1;
    }

    const matches = [...collected.values()].filter(entry =>
        pathOf(entry) !== scopePath
        && isInWindow(entry.updated, options.window)
        && (!options.udtAllowList || options.udtAllowList.includes(Number(entry.meta.udt))));

    return { entries: matches, truncated };
};

/** The node re-read alive at its restore snapshot — deleted flag gone, safe for a job. */
const fetchAliveByPath = async (
    authConfig: IAuthConfig,
    deviceId: string,
    backupPath: string,
    snaptime: string
): Promise<IM365Entry | undefined> => {
    const segments = backupPath.split('/');
    const leaf = segments.pop() ?? '';
    const { entries } = await searchM365(
        authConfig,
        deviceId,
        {
            pathRoot: getFullyEncodedURI(segments.join('/')),
            itemName: getFullyEncodedURI(unMaskNodeName(leaf)),
            count: 1
        },
        snaptime,
        { filterType: 'filterAnd', AND: ['!deleted'], OR: [] }
    );

    return entries[0];
};

/* ------------------------------------------------------------------------- *
 * The shared engine
 * ------------------------------------------------------------------------- */

const describeUserCandidate = (entry: IM365Entry) => {
    const state = entry.deleted === true
        ? `deleted ${entry.updated ?? 'at an unknown time'}`
        : 'still live';
    const upn = entry.meta.upn ?? entry.meta.mail;

    return `"${entry.meta.displayname ?? entry.name}"${upn ? ` <${upn}>` : ''} [${state}] — `
        + `retry with the exact UPN or the path ${pathOf(entry)}`;
};

const labelOfMatch = (match: IM365Match) =>
    match.entry.meta.subject ?? match.entry.meta.dname ?? match.entry.name;

const reportTarget = (target: IM365Target) => ({
    user: target.user.upn ?? target.user.input,
    name: labelOfMatch(target),
    path: target.path,
    humanPath: unmaskBackupPath(target.path),
    wasDeleted: target.deleted,
    ...target.entry.updated ? { updated: target.entry.updated } : {},
    snapshotTimestamp: target.snaptime
});

interface IM365FilteredRun {
    kind: 'mailbox' | 'onedrive';
    action: string;
    users: string[];
    connector?: string;
    folder?: string;
    searchTerm?: string;
    deletedOnly?: boolean;
    startTime?: string;
    endTime?: string;
    lookbackDays?: number;
    snaptime?: string;
    dryRun?: boolean;
    comment?: string;
}

const describeFilters = (run: IM365FilteredRun, window: IDateWindow) => [
    ...run.searchTerm ? [`searchTerm "${run.searchTerm}"`] : [],
    ...run.deletedOnly ? ['deleted items only'] : [],
    ...window.from ? [`changed after ${window.from.toISOString()}`] : [],
    ...window.to ? [`changed before ${window.to.toISOString()}`] : []
].join(', ');

const runM365FilteredRestore = async (authConfig: IAuthConfig, run: IM365FilteredRun) => {
    const user = authConfig.keepitGuid;
    let source = run.connector ? `connector ${run.connector}` : 'connector unresolved';

    try {
        const { window, problem: windowProblem } = resolveDateWindow(run);

        if (windowProblem) {
            throw new RestoreAuditError(windowProblem, 'refused');
        }

        const connectorsRequest = getConnectors(authConfig.keepitGuid);
        const connectors = await makeRequest(
            connectorsRequest.requestConfig,
            authConfig,
            connectorsRequest.applyDataCallback
        );
        const connector = resolveO365Connector(run.connector, connectors);
        source = `${connector.name} (${connector.guid})`;

        // A caller-supplied snaptime must name a real snapshot — same rule as the
        // SharePoint tools: the forward range answers "first at or after", and anything
        // but an exact hit would silently search a later state than asked for.
        let callerSnapshot: ISnapshotVersion | undefined;
        if (run.snaptime) {
            callerSnapshot = await snapshotRange(authConfig, connector.guid, run.snaptime, false);

            if (!callerSnapshot?.root
                || new Date(callerSnapshot.tstamp).getTime() !== new Date(run.snaptime).getTime()) {
                throw new RestoreAuditError(
                    `snaptime ${run.snaptime} does not name a snapshot on "${connector.name}". `
                    + 'Use get_snapshot_range to see which snapshots exist.',
                    'refused'
                );
            }
        }

        const browseSnaptime = callerSnapshot?.tstamp ?? await fetchLatestSnaptime(authConfig, connector.guid);

        if (!browseSnaptime) {
            throw new RestoreAuditError(
                `Connector "${connector.name}" has no completed snapshot to search.`,
                'not_found'
            );
        }

        // Per-user resolution and sweep. Misses are warnings — one missing user never
        // blocks the rest (the KART contract) — but a capped sweep is a hard problem:
        // silently restoring a subset of an unbounded match is worse than refusing.
        const warnings: string[] = [];
        const problems: string[] = [];
        const matches: IM365Match[] = [];
        const userReports: {
            input: string;
            upn?: string;
            displayName?: string;
            scope?: string;
            matchCount: number;
        }[] = [];

        for (const reference of run.users) {
            const resolution = await resolveM365User(authConfig, connector.guid, reference, browseSnaptime);

            if (!resolution.user) {
                userReports.push({ input: reference, matchCount: 0 });
                warnings.push(resolution.candidates?.length
                    ? `"${reference}" matches ${resolution.candidates.length} accounts — nothing was guessed. `
                    + `Candidates: ${resolution.candidates.slice(0, MAX_REPORTED_CANDIDATES)
                        .map(describeUserCandidate).join('; ')}.`
                    : `No account on "${connector.name}" matches "${reference}" — skipped.`);
                continue;
            }

            const account = resolution.user;
            const scope = run.kind === 'mailbox'
                ? await resolveMailboxScope(authConfig, connector.guid, account, run.folder, browseSnaptime)
                : await resolveOneDriveScope(authConfig, connector.guid, account, run.folder, browseSnaptime);

            if (!scope.path) {
                userReports.push({
                    input: reference,
                    ...account.upn ? { upn: account.upn } : {},
                    ...account.displayName ? { displayName: account.displayName } : {},
                    matchCount: 0
                });
                warnings.push(`${account.upn ?? reference}: ${scope.problem} — skipped.`);
                continue;
            }

            const sweep = await sweepMatches(
                authConfig,
                connector.guid,
                scope.path,
                {
                    searchTerm: run.searchTerm,
                    deletedOnly: run.deletedOnly,
                    window,
                    ...run.kind === 'onedrive' ? { udtAllowList: M365_ONEDRIVE_RESTORABLE_UDTS } : {}
                },
                browseSnaptime
            );

            if (sweep.truncated) {
                problems.push(
                    `${account.upn ?? reference}: more than ${M365_FILTERED_MAX_PAGES * M365_FILTERED_PAGE_SIZE} `
                    + `items under ${unmaskBackupPath(scope.path)} match the filters — narrow the folder, `
                    + 'search term or time window.'
                );
            }

            userReports.push({
                input: reference,
                ...account.upn ? { upn: account.upn } : {},
                ...account.displayName ? { displayName: account.displayName } : {},
                scope: unmaskBackupPath(scope.path),
                matchCount: sweep.entries.length
            });

            if (!sweep.entries.length) {
                warnings.push(
                    `${account.upn ?? reference}: nothing under ${unmaskBackupPath(scope.path)} matches `
                    + `${describeFilters(run, window) || 'the filters'} — skipped.`
                );
                continue;
            }

            matches.push(...sweep.entries.map(entry => ({
                user: account,
                entry,
                path: pathOf(entry),
                deleted: entry.deleted === true
            })));
        }

        if (matches.length > M365_FILTERED_MAX_ITEMS) {
            problems.push(
                `${matches.length} items match in total — more than the ${M365_FILTERED_MAX_ITEMS} one filtered `
                + 'call may restore. Narrow the filters, or split the request per user or folder.'
            );
        }

        // Restore snapshot per match: live items restore from the browse snapshot;
        // deleted items from the snapshot BEFORE their deletion was recorded, re-read
        // alive there (the alive entry keeps restorability verdicts and path expansion
        // exact). Tombstones deleted in the same backup run share the reverse lookup via
        // the cache.
        const targets: IM365Target[] = [];
        const snapshotBeforeCache = new Map<string, ISnapshotVersion | undefined>();

        for (const match of problems.length ? [] : matches) {
            if (!match.deleted) {
                targets.push({ ...match, snaptime: browseSnaptime, item: match.entry as unknown as IRestoreItemInput });
                continue;
            }

            const label = `${labelOfMatch(match)} (${unmaskBackupPath(match.path)})`;

            if (!match.entry.updated) {
                warnings.push(`${label} carries no deletion timestamp, so its pre-deletion snapshot `
                    + 'cannot be determined — skipped.');
                continue;
            }

            const cached = snapshotBeforeCache.has(match.entry.updated);
            const snapshot = cached
                ? snapshotBeforeCache.get(match.entry.updated)
                : await snapshotRange(authConfig, connector.guid, match.entry.updated, true);

            if (!cached) {
                snapshotBeforeCache.set(match.entry.updated, snapshot);
            }

            if (!snapshot?.root) {
                warnings.push(`${label} was already deleted in the earliest retained snapshot, so no backup `
                    + 'holds it live — it cannot be restored. Skipped.');
                continue;
            }

            const alive = await fetchAliveByPath(authConfig, connector.guid, match.path, snapshot.tstamp);

            if (!alive) {
                warnings.push(`${label} is not present as a live item in the ${snapshot.tstamp} snapshot — skipped.`);
                continue;
            }

            targets.push({ ...match, snaptime: snapshot.tstamp, item: alive as unknown as IRestoreItemInput });
        }

        // One job carries one SnapshotId; within a snapshot, KART-style size/count caps
        // split the selection into batches.
        const chunks = chunkRestoreBatches(
            targets,
            target => target.snaptime,
            target => Number(target.entry.meta.size) || 0,
            M365_FILTERED_JOB_MAX_ITEMS,
            M365_FILTERED_JOB_MAX_BYTES
        );

        const buildResult = (jobs: IM365Job[], dryRun: boolean) => ({
            connector,
            kind: run.kind,
            dryRun,
            snapshotTimestamp: browseSnaptime,
            filters: {
                ...run.folder ? { folder: run.folder } : {},
                ...run.searchTerm ? { searchTerm: run.searchTerm } : {},
                ...run.deletedOnly ? { deletedOnly: true } : {},
                ...window.from ? { from: window.from.toISOString() } : {},
                ...window.to ? { to: window.to.toISOString() } : {}
            },
            users: userReports,
            matchCount: targets.length,
            matches: targets.slice(0, MAX_REPORTED_CANDIDATES).map(reportTarget),
            jobCount: dryRun ? chunks.length : jobs.length,
            jobs,
            ...warnings.length ? { warnings } : {},
            ...problems.length ? { problems } : {}
        });

        if (run.dryRun) {
            logRestoreAudit({
                action: run.action,
                user,
                source,
                target: 'dry run',
                outcome: 'submitted',
                detail: `dry run; ${targets.length} item(s) across ${chunks.length} job(s)`
            });

            return {
                result: buildResult([], true),
                success: true,
                messages: [
                    `${targets.length} item(s) match across ${userReports.length} account(s) on "${connector.name}" `
                    + `and would be restored in ${chunks.length} job(s):`,
                    ...userReports.map(report =>
                        `- ${report.upn ?? report.input}: ${report.matchCount} match(es)`
                        + `${report.scope ? ` under ${report.scope}` : ''}`),
                    ...targets.slice(0, MAX_REPORTED_CANDIDATES).map(target =>
                        `  - ${labelOfMatch(target)} (${unmaskBackupPath(target.path)})`
                        + `${target.deleted ? ` [deleted; restores from the ${target.snaptime} snapshot]` : ''}`),
                    ...targets.length > MAX_REPORTED_CANDIDATES
                        ? [`  ... and ${targets.length - MAX_REPORTED_CANDIDATES} more`]
                        : [],
                    ...warnings,
                    ...problems,
                    'Nothing was scheduled — this was a dry run. Re-run with dryRun false to restore.'
                ]
            };
        }

        // Unbounded sweeps refuse BEFORE any write; per-user misses deliberately do not.
        if (problems.length) {
            throw new RestoreAuditError(
                `Refusing to restore: ${problems.join(' ')}`,
                'refused'
            );
        }

        if (!targets.length) {
            logRestoreAudit({
                action: run.action,
                user,
                source,
                outcome: 'submitted',
                detail: '0 matches; nothing scheduled'
            });

            return {
                result: buildResult([], false),
                success: true,
                messages: [
                    `Nothing matched the filters on "${connector.name}" — no restore was scheduled.`,
                    ...warnings
                ]
            };
        }

        const jobs: IM365Job[] = [];

        for (const chunk of chunks) {
            const restore = await restoreSnapshotItems(authConfig, {
                device: connector.guid,
                items: chunk.map(target => target.item),
                snaptime: chunk[0].snaptime,
                // A recursive sweep can match a folder and items inside it; nested paths
                // must not restore twice.
                deNestSelection: true,
                ...run.comment ? { comment: run.comment } : {}
            } as unknown as Parameters<typeof restoreSnapshotItems>[1]);

            // One snapshot per chunk, so normally one scheduled job — but if the size cap
            // ever splits it, every id is still reported.
            const scheduled = scheduledJobsOf(restore.result);

            jobs.push({
                jobId: scheduled.map(job => job.jobId).join(', '),
                snapshotId: scheduled[0].snapshotId,
                snapshotTimestamp: scheduled[0].snapshotTimestamp,
                itemCount: chunk.length,
                paths: restore.result.paths
            });
        }

        logRestoreAudit({
            action: run.action,
            user,
            source,
            target: 'InPlace',
            outcome: 'submitted',
            detail: `${jobs.map(job => `jobId ${job.jobId}`).join(', ')}; ${targets.length} item(s)`
        });

        return {
            result: buildResult(jobs, false),
            success: true,
            messages: [
                `Scheduled ${jobs.length} restore job(s) on "${connector.name}" for ${targets.length} matched `
                + `item(s)${jobs.length > 1 ? ' (split per snapshot and job-size cap)' : ''}: `
                + `${jobs.map(job => `${job.jobId} (${job.itemCount} from ${job.snapshotTimestamp})`).join(', ')}.`,
                ...warnings,
                'Track progress with get_active_jobs, then call check_restore_outcome with each jobId to confirm '
                + 'what was actually restored before reporting success.'
            ]
        };
    } catch (error) {
        logRestoreAudit({
            action: run.action,
            user,
            source,
            outcome: restoreAuditOutcomeOf(error),
            detail: (error as Error).message
        });
        throw error;
    }
};

export const restoreM365Mailbox = (authConfig: IAuthConfig, params: TMailboxParams) =>
    runM365FilteredRestore(authConfig, {
        kind: 'mailbox',
        action: 'restore_m365_mailbox',
        users: params.users,
        connector: params.connector,
        folder: params.folder,
        searchTerm: params.searchTerm,
        deletedOnly: params.deletedOnly,
        startTime: params.startTime,
        endTime: params.endTime,
        lookbackDays: params.lookbackDays,
        snaptime: params.snaptime,
        dryRun: params.dryRun,
        comment: params.comment
    });

export const restoreM365OnedriveData = (authConfig: IAuthConfig, params: TOnedriveParams) =>
    runM365FilteredRestore(authConfig, {
        kind: 'onedrive',
        action: 'restore_m365_onedrive_data',
        users: params.users,
        connector: params.connector,
        folder: params.folder,
        searchTerm: params.searchTerm,
        deletedOnly: params.deletedOnly,
        startTime: params.startTime,
        endTime: params.endTime,
        lookbackDays: params.lookbackDays,
        snaptime: params.snaptime,
        dryRun: params.dryRun,
        comment: params.comment
    });
