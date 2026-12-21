/**
 * SharePoint restore addressed the way a customer speaks: a site by URL or title, a file
 * by name or URL — instead of by item ids gathered from a search.
 *
 * Adopted from the KART MCP server (`BOHR/bohr`, `restore_sharepoint_site` /
 * `restore_sharepoint_item`), merged with what this repo already had: resolution is new,
 * everything from the resolved node onward is the existing browsing restore
 * (`restoreSnapshotItems`) — so the job carries the same verified rules (DeltaAppend /
 * FileConflictResolutionMode Restore / InPlace), the same restorability checks, the
 * SharePoint attachment expansion (KNOS-15703), and the `restoreLocalTermStore` option
 * KART's site tool lacked.
 *
 * Two properties are load-bearing, both KART's and kept:
 *  - The masked restore path is taken verbatim from the `id` bsearch returns (the `kng`
 *    scheme). Name masking is never re-implemented here; `unMaskNodeName` is used only to
 *    display paths and to turn a caller-supplied backup path back into the raw node name
 *    for a lookup.
 *  - Ambiguity is reported, never guessed: several matches come back as a candidate list
 *    (each with its exact backup path as the retry handle) and nothing is restored.
 *
 * Snapshot selection: a caller-supplied `snaptime` wins and must name a real snapshot;
 * otherwise each object restores from the snapshot nearest its own last-updated time — for
 * a deleted object that is the snapshot *before* its tombstone was recorded, and objects
 * from different snapshots are grouped into one job per snapshot.
 */
import { getBSearch } from '../../api/bsearch-api.js';
import { getConnectors } from '../../api/connectors-api.js';
import { getSnapshotVersions } from '../../api/snapshot-api.js';
import { getFullyEncodedURI } from '../../helpers/url.helper.js';
import { makeRequest } from '../../helpers/make-request.helper.js';
import { unMaskNodeName } from '../../helpers/encode.helper.js';
import { logRestoreAudit, RestoreAuditError, restoreAuditOutcomeOf } from './restore-audit.helper.js';
import { fetchLatestSnaptime, restoreSnapshotItems, scheduledJobsOf } from './restore-tools.helper.js';
import {
    CLOUD_TYPES,
    ITEM_ID_PATH_OFFSET,
    MAX_REPORTED_CANDIDATES,
    MAX_SP_RESOLVE_CANDIDATES,
    SP_SITE_UDT,
    SP_SITE_URL_META_KEY,
    SP_SITES_ROOT
} from './restore.constants.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import type { IBSearchParams, IFilteringParams } from '../../api/api-types/bsearch-api.js';
import type { IResolvedConnector, IRestoreItemInput, ISnapshotVersion } from './restore.interfaces.js';
import type { z } from 'zod';
import type {
    RestoreSharepointItemRequestSchema,
    RestoreSharepointSiteRequestSchema
} from '../../utils/schemas/requests/restore.schemas.js';

type TSiteParams = z.infer<typeof RestoreSharepointSiteRequestSchema>;
type TItemParams = z.infer<typeof RestoreSharepointItemRequestSchema>;

/** The bsearch entry shape the resolution works with (normalized by `getBSearch`). */
interface ISpEntry {
    id: string;
    name: string;
    deleted?: boolean | string;
    updated?: string;
    meta: { udt?: string; dname?: string; site_url?: string; [key: string]: string | undefined; };
}

/** One resolved node, before its restore snapshot is worked out. */
interface ISpObject {
    /** The caller's reference, verbatim. */
    input: string;
    entry: ISpEntry;
    /** id-derived masked path — the restore path, and the exact retry handle. */
    path: string;
    deleted: boolean;
}

/** A node whose restore snapshot resolved, ready to be grouped into a job. */
interface ISpTarget extends ISpObject {
    snapshot: ISnapshotVersion;
    /** The node as it exists in that snapshot: alive, and the item the job restores. */
    item: IRestoreItemInput;
}

/** How one reference resolved: an object, a candidate list, or a reason it cannot. */
interface ISpResolution {
    object?: ISpObject;
    candidates?: ISpObject[];
    problem?: string;
}

interface ISpJob {
    jobId: string;
    snapshotId: string;
    snapshotTimestamp: string;
    objects: ReturnType<typeof reportTarget>[];
    paths: string[];
}

/* ------------------------------------------------------------------------- *
 * Pure reference-parsing helpers (exported for scripts/restore-smoke.mjs).
 * ------------------------------------------------------------------------- */

/** URL-shaped input, normalized the way `site_url` stores it: no trailing slash. */
export const normalizeSiteUrlRef = (ref: string) => ref.trim().replace(/\/+$/, '');

export const isUrlRef = (ref: string) => /^https?:\/\//i.test(ref.trim());

export const isBackupPathRef = (ref: string) => ref.trim().startsWith(`${SP_SITES_ROOT}/`);

/**
 * An item URL split into the pieces resolution needs: the origin, the decoded path
 * segments, and the leaf (file) name. Segments are decoded because a browser-copied URL
 * carries `%20` where the backup stores a space.
 */
export const parseItemUrl = (ref: string): { origin: string; segments: string[]; leaf: string; } | undefined => {
    let url: URL;

    try {
        url = new URL(normalizeSiteUrlRef(ref));
    } catch {
        return undefined;
    }

    const segments = url.pathname.split('/').filter(Boolean).map(segment => {
        try {
            return decodeURIComponent(segment);
        } catch {
            return segment;
        }
    });
    const leaf = segments.pop();

    return leaf ? { origin: url.origin, segments, leaf } : undefined;
};

/** A masked backup path rendered for humans — the exact inverse of the id's masking. */
export const unmaskBackupPath = (path: string) =>
    path.split('/').map(segment => unMaskNodeName(segment)).join('/');

/* ------------------------------------------------------------------------- *
 * Lookups
 * ------------------------------------------------------------------------- */

const searchSharePoint = async (
    authConfig: IAuthConfig,
    deviceId: string,
    params: Pick<IBSearchParams, 'pathRoot' | 'itemName' | 'searchTerms' | 'enableNameSearch' | 'count' | 'recursive'>,
    snaptime: string,
    filter?: IFilteringParams
) => {
    const { requestConfig, applyDataCallback } = getBSearch(
        authConfig.keepitGuid,
        { device: deviceId, snaptime, pathRoot: SP_SITES_ROOT, ...params },
        filter
    );

    const response = await makeRequest(requestConfig, authConfig, applyDataCallback);

    return response.results.entry as unknown as ISpEntry[];
};

const toSpObject = (input: string, entry: ISpEntry): ISpObject => ({
    input,
    entry,
    path: entry.id.slice(ITEM_ID_PATH_OFFSET),
    deleted: entry.deleted === true
});

/**
 * A caller-supplied exact backup path (`/SharePoint/...`, as reported in a candidate
 * list) → the node itself. The leaf segment is masked in the path but bsearch's
 * `itemName` matches the RAW node name, so it is unmasked for the lookup — display-side
 * use of the existing helper, never path construction.
 */
const fetchByBackupPath = async (
    authConfig: IAuthConfig,
    deviceId: string,
    backupPath: string,
    snaptime: string,
    filter?: IFilteringParams
): Promise<ISpEntry | undefined> => {
    const segments = backupPath.trim().replace(/\/+$/, '').split('/');
    const leaf = segments.pop();

    if (!leaf) {
        return undefined;
    }

    const [entry] = await searchSharePoint(
        authConfig,
        deviceId,
        {
            pathRoot: getFullyEncodedURI(segments.join('/')),
            itemName: getFullyEncodedURI(unMaskNodeName(leaf)),
            count: 1
        },
        snaptime,
        filter
    );

    return entry;
};

const SITE_FILTER: IFilteringParams = { filterType: 'filterAnd', AND: [`udt=${SP_SITE_UDT}`], OR: [] };

/**
 * Resolves one site reference — a URL, a display title, or an exact backup path.
 *
 * Order reflects how exact each match is: the indexed `site_url` filter and the raw-name
 * lookup are exact but case-sensitive, so a miss falls back to the name search, which
 * matches both the URL and the title case-insensitively and can come back ambiguous.
 * Tombstoned sites are found too — restoring a deleted site is the main use case.
 */
const resolveSite = async (
    authConfig: IAuthConfig,
    deviceId: string,
    input: string,
    snaptime: string
): Promise<ISpResolution> => {
    const trimmed = input.trim();

    if (isBackupPathRef(trimmed)) {
        const entry = await fetchByBackupPath(authConfig, deviceId, trimmed, snaptime, SITE_FILTER);

        return entry ? { object: toSpObject(input, entry) } : {};
    }

    if (isUrlRef(trimmed)) {
        const url = normalizeSiteUrlRef(trimmed);

        const byUrl = await searchSharePoint(
            authConfig,
            deviceId,
            { count: MAX_SP_RESOLVE_CANDIDATES },
            snaptime,
            { filterType: 'filterAnd', AND: [`${SP_SITE_URL_META_KEY}=${url},udt=${SP_SITE_UDT}`], OR: [] }
        );

        if (byUrl.length === 1) {
            return { object: toSpObject(input, byUrl[0]) };
        }

        // The same URL can exist twice when a deleted site's address was reused.
        if (byUrl.length > 1) {
            return { candidates: byUrl.map(entry => toSpObject(input, entry)) };
        }

        const byName = await searchSharePoint(
            authConfig,
            deviceId,
            { itemName: getFullyEncodedURI(url), count: 1 },
            snaptime,
            SITE_FILTER
        );

        if (byName.length === 1) {
            return { object: toSpObject(input, byName[0]) };
        }

        // Both exact lookups are case-sensitive, but a pasted URL often is not. The name
        // search on the URL's last segment is case-insensitive (verified live); the hits
        // are then compared to the whole URL case-insensitively, so a URL reference can
        // recover from casing but can never fuzzy-match a *different* site. Near-misses
        // are reported as candidates, not guessed.
        const slug = url.split('/').filter(Boolean).pop();
        const bySlug = slug
            ? await searchSharePoint(
                authConfig,
                deviceId,
                { enableNameSearch: 1, searchTerms: getFullyEncodedURI(slug), count: MAX_SP_RESOLVE_CANDIDATES },
                snaptime,
                SITE_FILTER
            )
            : [];
        const exactUrl = bySlug.filter(entry => entry.name.toLowerCase() === url.toLowerCase());

        if (exactUrl.length === 1) {
            return { object: toSpObject(input, exactUrl[0]) };
        }

        return bySlug.length ? { candidates: bySlug.map(entry => toSpObject(input, entry)) } : {};
    }

    const found = await searchSharePoint(
        authConfig,
        deviceId,
        { enableNameSearch: 1, searchTerms: getFullyEncodedURI(trimmed), count: MAX_SP_RESOLVE_CANDIDATES },
        snaptime,
        SITE_FILTER
    );

    if (!found.length) {
        return {};
    }

    if (found.length === 1) {
        return { object: toSpObject(input, found[0]) };
    }

    // "HR" matches every HR-* site; when exactly one site IS the reference — by URL or by
    // title — that is not an ambiguity.
    const lowered = normalizeSiteUrlRef(trimmed).toLowerCase();
    const exact = found.filter(entry =>
        entry.name.toLowerCase() === lowered || entry.meta.dname?.toLowerCase() === lowered);

    return exact.length === 1
        ? { object: toSpObject(input, exact[0]) }
        : { candidates: found.map(entry => toSpObject(input, entry)) };
};

/**
 * Resolves one item reference inside SharePoint — an exact backup path, a full item URL,
 * or a file/item name (scoped to a site when one was given).
 *
 * The exact recursive `itemName` lookup is the primary path: verified to return exactly
 * the node carrying that name. The fuzzy name search also matches every per-file system
 * and field node, so it only runs as a fallback and never auto-picks from several hits.
 */
const resolveItem = async (
    authConfig: IAuthConfig,
    deviceId: string,
    sitePath: string | undefined,
    input: string,
    snaptime: string
): Promise<ISpResolution> => {
    const trimmed = input.trim();

    if (isBackupPathRef(trimmed)) {
        const entry = await fetchByBackupPath(authConfig, deviceId, trimmed, snaptime);

        return entry ? { object: toSpObject(input, entry) } : {};
    }

    let leaf = trimmed;
    let scope = sitePath ?? SP_SITES_ROOT;
    /** Folder segments from an item URL, used to narrow same-named matches. */
    let hints: string[] = [];

    if (isUrlRef(trimmed)) {
        const parsed = parseItemUrl(trimmed);

        if (!parsed) {
            return { problem: `"${input}" is not a usable item URL — pass the site and the file name separately.` };
        }

        // The longest URL prefix that is a known site wins, so subsite URLs resolve to the
        // subsite rather than its parent.
        let siteEntry: ISpEntry | undefined;
        for (let take = parsed.segments.length; take >= 0 && !siteEntry; take -= 1) {
            const candidateUrl = [parsed.origin, ...parsed.segments.slice(0, take)].join('/');
            const [hit] = await searchSharePoint(
                authConfig,
                deviceId,
                { count: 1 },
                snaptime,
                { filterType: 'filterAnd', AND: [`${SP_SITE_URL_META_KEY}=${candidateUrl},udt=${SP_SITE_UDT}`], OR: [] }
            );

            if (hit) {
                siteEntry = hit;
                hints = parsed.segments.slice(take);
            }
        }

        if (!siteEntry) {
            return {
                problem: `No backed-up site matches any prefix of "${input}". `
                    + 'Resolve the site first (restore_sharepoint_site with dryRun) or pass site and file name separately.'
            };
        }

        scope = siteEntry.id.slice(ITEM_ID_PATH_OFFSET);
        leaf = parsed.leaf;
    }

    const found = await searchSharePoint(
        authConfig,
        deviceId,
        {
            pathRoot: getFullyEncodedURI(scope),
            recursive: 1,
            itemName: getFullyEncodedURI(leaf),
            count: MAX_SP_RESOLVE_CANDIDATES
        },
        snaptime,
        { filterType: 'filterAnd', AND: ['!sys'], OR: [] }
    );

    let candidates = found.map(entry => toSpObject(input, entry));

    // An item URL's folder segments must all appear in the match's real path, in order —
    // that is what separates /Reports/Q1/budget.xlsx from /Archive/Q1/budget.xlsx.
    if (hints.length) {
        const narrowed = candidates.filter(candidate => {
            const human = unmaskBackupPath(candidate.path).toLowerCase();
            let position = 0;

            return hints.every(hint => {
                const at = human.indexOf(`/${hint.toLowerCase()}/`, position);

                if (at === -1) {
                    return false;
                }
                position = at + hint.length;

                return true;
            });
        });

        if (narrowed.length) {
            candidates = narrowed;
        }
    }

    if (candidates.length === 1) {
        return { object: candidates[0] };
    }

    if (candidates.length > 1) {
        return { candidates };
    }

    // Exact-name miss: fall back to the fuzzy search, but only to *suggest* — it matches
    // system and field nodes too, so a single fuzzy hit is accepted, several are reported.
    const fuzzy = await searchSharePoint(
        authConfig,
        deviceId,
        {
            pathRoot: getFullyEncodedURI(scope),
            recursive: 1,
            enableNameSearch: 1,
            searchTerms: getFullyEncodedURI(leaf),
            count: MAX_SP_RESOLVE_CANDIDATES
        },
        snaptime,
        { filterType: 'filterAnd', AND: ['!sys'], OR: [] }
    );

    const unique = [...new Map(fuzzy.map(entry => [entry.id, entry])).values()]
        .map(entry => toSpObject(input, entry));

    if (unique.length === 1) {
        return { object: unique[0] };
    }

    return unique.length ? { candidates: unique } : {};
};

/* ------------------------------------------------------------------------- *
 * Connector and snapshot resolution
 * ------------------------------------------------------------------------- */

/**
 * Resolves the connector, insisting on o365-admin and naming the mistake when it is not.
 * Shared with the filtered M365 restore (`restore-m365-filtered.helper.ts`).
 */
export const resolveO365Connector = (
    ref: string | undefined,
    connectors: IResolvedConnector[]
): IResolvedConnector => {
    const o365 = connectors.filter(connector => connector.type === CLOUD_TYPES.OFFICE365);
    const describe = (connector: IResolvedConnector) => `"${connector.name}" (${connector.guid}, ${connector.type})`;
    const narrow = (connector: IResolvedConnector): IResolvedConnector =>
        ({ guid: connector.guid, name: connector.name, type: connector.type });
    const trimmed = ref?.trim();

    if (!trimmed) {
        if (o365.length === 1) {
            return narrow(o365[0]);
        }

        throw new RestoreAuditError(o365.length
            ? `This account has ${o365.length} Microsoft 365 connectors — name the one to restore into: `
            + `${o365.map(describe).join(', ')}.`
            : 'This account has no accessible o365-admin (Microsoft 365) connector, so no SharePoint data is backed up.',
        'refused');
    }

    const lowered = trimmed.toLowerCase();
    const exact = connectors.filter(connector =>
        connector.guid.toLowerCase() === lowered || connector.name.toLowerCase() === lowered);
    const matches = exact.length
        ? exact
        : connectors.filter(connector =>
            connector.name.toLowerCase().includes(lowered)
            || connector.guid.toLowerCase().startsWith(lowered));

    if (!matches.length) {
        throw new RestoreAuditError(
            `No accessible connector matches "${trimmed}". `
            + (o365.length
                ? `Microsoft 365 connectors on this account: ${o365.map(describe).join(', ')}.`
                : 'This account has no accessible o365-admin (Microsoft 365) connector.'),
            'not_found'
        );
    }

    const o365Matches = matches.filter(connector => connector.type === CLOUD_TYPES.OFFICE365);

    if (!o365Matches.length) {
        throw new RestoreAuditError(
            `"${trimmed}" matches ${matches.map(describe).join(', ')}, none of which is an o365-admin connector — `
            + 'Microsoft 365 data (SharePoint, mailboxes, OneDrive) lives on the tenant\'s Microsoft 365 connector. '
            + (o365.length ? `Microsoft 365 connectors: ${o365.map(describe).join(', ')}.` : ''),
            'refused'
        );
    }

    if (o365Matches.length > 1) {
        throw new RestoreAuditError(
            `"${trimmed}" matches several Microsoft 365 connectors — pass the guid of the one you mean: `
            + `${o365Matches.map(describe).join(', ')}.`,
            'refused'
        );
    }

    return narrow(o365Matches[0]);
};

/** One snapshot at-or-after `start` (forward) or strictly-before it (reverse). Shared. */
export const snapshotRange = async (
    authConfig: IAuthConfig,
    deviceId: string,
    start: string,
    reverse: boolean
): Promise<ISnapshotVersion | undefined> => {
    const { requestConfig, applyDataCallback } = getSnapshotVersions(authConfig.keepitGuid, deviceId, {
        start: new Date(start).toISOString(),
        span: reverse ? 'P1Y' : 'P1D',
        count: 1,
        ...reverse ? { reverse: true } : {}
    });
    const [snapshot] = await makeRequest(requestConfig, authConfig, applyDataCallback);

    return snapshot;
};

/**
 * Which snapshot one object restores from when the caller named none: the one nearest its
 * own last-updated time. For a tombstone `updated` is when the DELETION was recorded, so
 * "last seen" is the snapshot strictly before; the node is then re-read there and only
 * accepted if it exists, alive.
 */
const resolveTargetSnapshot = async (
    authConfig: IAuthConfig,
    deviceId: string,
    object: ISpObject,
    label: string
): Promise<{ target?: ISpTarget; problem?: string; }> => {
    if (!object.entry.updated) {
        return { problem: `${label} carries no snapshot timestamp, so the snapshot to restore from cannot be determined.` };
    }

    const snapshot = await snapshotRange(authConfig, deviceId, object.entry.updated, object.deleted);

    if (!snapshot?.root) {
        return {
            problem: object.deleted
                ? `${label} was already deleted in the earliest retained snapshot (${object.entry.updated}), so no `
                + 'backup holds it live. It cannot be restored from this connector.'
                : `No snapshot with a restorable id was found for ${label} at ${object.entry.updated}.`
        };
    }

    const live = await fetchByBackupPath(
        authConfig,
        deviceId,
        object.path,
        snapshot.tstamp,
        { filterType: 'filterAnd', AND: ['!deleted'], OR: [] }
    );

    if (!live) {
        return {
            problem: `${label} is not present as a live object in the ${snapshot.tstamp} snapshot, `
                + 'so there is nothing to restore from it.'
        };
    }

    return { target: { ...object, snapshot, item: live as unknown as IRestoreItemInput } };
};

/* ------------------------------------------------------------------------- *
 * The shared engine
 * ------------------------------------------------------------------------- */

const labelOf = (object: ISpObject) =>
    object.entry.meta.site_url ?? object.entry.name ?? object.input;

const describeCandidate = (candidate: ISpObject) => {
    const state = candidate.deleted
        ? `deleted ${candidate.entry.updated ?? 'at an unknown time'}`
        : 'still live';
    const title = candidate.entry.meta.dname && candidate.entry.meta.dname !== candidate.entry.name
        ? ` "${candidate.entry.meta.dname}"`
        : '';

    return `${unmaskBackupPath(candidate.path)}${title} [${state}] — retry with the exact path ${candidate.path}`;
};

const reportTarget = (target: ISpTarget) => ({
    input: target.input,
    name: target.entry.name,
    ...target.entry.meta.dname && target.entry.meta.dname !== target.entry.name
        ? { title: target.entry.meta.dname }
        : {},
    ...target.entry.meta.site_url ? { siteUrl: target.entry.meta.site_url } : {},
    path: target.path,
    humanPath: unmaskBackupPath(target.path),
    wasDeleted: target.deleted,
    snapshotId: target.snapshot.root,
    snapshotTimestamp: target.snapshot.tstamp
});

interface ISpRestoreRun {
    kind: 'site' | 'item';
    action: string;
    references: string[];
    connector?: string;
    site?: string;
    snaptime?: string;
    dryRun?: boolean;
    comment?: string;
    restoreLocalTermStore?: boolean;
}

const runSharePointRestore = async (authConfig: IAuthConfig, run: ISpRestoreRun) => {
    const user = authConfig.keepitGuid;
    let source = run.connector ? `connector ${run.connector}` : 'connector unresolved';

    try {
        const connectorsRequest = getConnectors(authConfig.keepitGuid);
        const connectors = await makeRequest(
            connectorsRequest.requestConfig,
            authConfig,
            connectorsRequest.applyDataCallback
        );
        const connector = resolveO365Connector(run.connector, connectors);
        source = `${connector.name} (${connector.guid})`;

        // A caller-supplied snaptime must name a real snapshot: the forward range answers
        // "first at or after", so anything but an exact hit would silently restore a later
        // state than asked for. Refuse instead of guessing.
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
                `Connector "${connector.name}" has no completed snapshot to read SharePoint from.`,
                'not_found'
            );
        }

        // The item tool's optional site scope resolves once, up front.
        let sitePath: string | undefined;
        if (run.kind === 'item' && run.site) {
            const scope = await resolveSite(authConfig, connector.guid, run.site, browseSnaptime);

            if (!scope.object) {
                throw new RestoreAuditError(
                    scope.candidates?.length
                        ? `The site scope "${run.site}" matches ${scope.candidates.length} sites — `
                        + `${scope.candidates.slice(0, MAX_REPORTED_CANDIDATES).map(describeCandidate).join('; ')}.`
                        : `The site scope "${run.site}" does not match any backed-up site on "${connector.name}".`,
                    scope.candidates?.length ? 'refused' : 'not_found'
                );
            }
            sitePath = scope.object.path;
        }

        const problems: string[] = [];
        const resolved: ISpObject[] = [];

        for (const reference of run.references) {
            const resolution = run.kind === 'site'
                ? await resolveSite(authConfig, connector.guid, reference, browseSnaptime)
                : await resolveItem(authConfig, connector.guid, sitePath, reference, browseSnaptime);

            if (resolution.object) {
                resolved.push(resolution.object);
                continue;
            }

            if (resolution.problem) {
                problems.push(resolution.problem);
                continue;
            }

            if (resolution.candidates?.length) {
                const named = resolution.candidates.slice(0, MAX_REPORTED_CANDIDATES);
                problems.push(
                    `"${reference}" matches ${resolution.candidates.length} objects — nothing was guessed. `
                    + `Candidates: ${named.map(describeCandidate).join('; ')}`
                    + `${resolution.candidates.length > named.length
                        ? `; and ${resolution.candidates.length - named.length} more`
                        : ''}.`
                );
                continue;
            }

            problems.push(
                `"${reference}" was not found in the ${browseSnaptime} snapshot of "${connector.name}"`
                + `${run.kind === 'item' && sitePath ? ` under ${unmaskBackupPath(sitePath)}` : ''}.`
            );
        }

        // Snapshot per object. With a caller snaptime everything reads from that snapshot
        // and the object must be alive in it; otherwise each object picks its own.
        const targets: ISpTarget[] = [];

        for (const object of resolved) {
            const label = `${labelOf(object)} (${unmaskBackupPath(object.path)})`;

            if (callerSnapshot) {
                if (object.deleted) {
                    problems.push(
                        `${label} was already deleted in the ${callerSnapshot.tstamp} snapshot. Omit snaptime to `
                        + 'restore it from the snapshot it was last seen in.'
                    );
                    continue;
                }
                targets.push({ ...object, snapshot: callerSnapshot, item: object.entry as unknown as IRestoreItemInput });
                continue;
            }

            const { target, problem } = await resolveTargetSnapshot(authConfig, connector.guid, object, label);

            if (target) {
                targets.push(target);
            } else if (problem) {
                problems.push(problem);
            }
        }

        // Group by snapshot — one job carries one SnapshotId.
        const groups = [...targets.reduce((map, target) => {
            const existing = map.get(target.snapshot.root);

            if (existing) {
                existing.push(target);
            } else {
                map.set(target.snapshot.root, [target]);
            }

            return map;
        }, new Map<string, ISpTarget[]>()).values()];

        const buildResult = (jobs: ISpJob[], dryRun: boolean) => ({
            connector,
            kind: run.kind,
            dryRun,
            snapshotTimestamp: browseSnaptime,
            objects: targets.map(reportTarget),
            objectCount: targets.length,
            jobCount: dryRun ? groups.length : jobs.length,
            jobs,
            ...problems.length ? { problems } : {}
        });

        if (run.dryRun) {
            logRestoreAudit({
                action: run.action,
                user,
                source,
                target: 'dry run',
                outcome: 'submitted',
                detail: `dry run; ${targets.length} ${run.kind}(s) resolvable across ${groups.length} snapshot(s)`
            });

            return {
                result: buildResult([], true),
                success: true,
                messages: [
                    `${targets.length} of ${run.references.length} requested ${run.kind}(s) resolved on `
                    + `"${connector.name}" and would be restored in ${groups.length} job(s):`,
                    ...targets.map(target =>
                        `- ${labelOf(target)} -> ${target.path} from the ${target.snapshot.tstamp} snapshot`
                        + `${target.deleted ? ' (currently deleted; restoring the last state it was seen in)' : ''}`),
                    ...problems,
                    'Nothing was scheduled — this was a dry run. Re-run with dryRun false to restore.'
                ]
            };
        }

        if (!targets.length) {
            throw new RestoreAuditError(
                `No SharePoint ${run.kind} could be resolved for restore on "${connector.name}". `
                + problems.join(' '),
                problems.length ? 'refused' : 'not_found'
            );
        }

        // A partially-resolvable request is refused outright: a SharePoint restore writes
        // to production, and quietly restoring some of what was named is worse than an
        // error the caller can correct and repeat.
        if (problems.length) {
            throw new RestoreAuditError(
                `Refusing to restore — ${problems.length} of ${run.references.length} requested ${run.kind}(s) `
                + `could not be resolved on "${connector.name}": ${problems.join(' ')}`,
                'refused'
            );
        }

        const jobs: ISpJob[] = [];

        for (const group of groups) {
            const [first] = group;
            const restore = await restoreSnapshotItems(authConfig, {
                device: connector.guid,
                items: group.map(entry => entry.item),
                snaptime: first.snapshot.tstamp,
                ...run.comment ? { comment: run.comment } : {},
                // Site in-place restores only: the term-store option KART's tool lacked.
                ...run.restoreLocalTermStore ? { restoreLocalTermStore: true } : {}
            } as unknown as Parameters<typeof restoreSnapshotItems>[1]);

            // One snapshot per delegated call, so normally one scheduled job — but if the
            // size cap ever splits it, every id is still reported.
            const scheduled = scheduledJobsOf(restore.result);

            jobs.push({
                jobId: scheduled.map(job => job.jobId).join(', '),
                snapshotId: scheduled[0].snapshotId,
                snapshotTimestamp: scheduled[0].snapshotTimestamp,
                objects: group.map(reportTarget),
                paths: restore.result.paths
            });
        }

        logRestoreAudit({
            action: run.action,
            user,
            source,
            target: 'InPlace',
            outcome: 'submitted',
            detail: `${jobs.map(job => `jobId ${job.jobId}`).join(', ')}; ${targets.length} ${run.kind}(s)`
        });

        return {
            result: buildResult(jobs, false),
            success: true,
            messages: [
                `Scheduled ${jobs.length} SharePoint ${run.kind} restore job(s) on "${connector.name}" for `
                + `${targets.length} ${run.kind}(s)`
                + `${jobs.length > 1 ? ' — one per snapshot, because the objects were last seen at different times' : ''}: `
                + `${jobs.map(job => `${job.jobId} (${job.objects.length} from ${job.snapshotTimestamp})`).join(', ')}.`,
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

export const restoreSharepointSite = (authConfig: IAuthConfig, params: TSiteParams) =>
    runSharePointRestore(authConfig, {
        kind: 'site',
        action: 'restore_sharepoint_site',
        references: params.sites,
        connector: params.connector,
        snaptime: params.snaptime,
        dryRun: params.dryRun,
        comment: params.comment,
        restoreLocalTermStore: params.restoreLocalTermStore
    });

export const restoreSharepointItem = (authConfig: IAuthConfig, params: TItemParams) =>
    runSharePointRestore(authConfig, {
        kind: 'item',
        action: 'restore_sharepoint_item',
        references: params.items,
        connector: params.connector,
        site: params.site,
        snaptime: params.snaptime,
        dryRun: params.dryRun,
        comment: params.comment
    });
