/**
 * Entra ID directory-object restore — user objects by UPN, group objects by name.
 *
 * Adopted from the KART MCP server (`BOHR/bohr`, `restore_entra_user` /
 * `restore_entra_group`). Each tool has two modes:
 *  - **named**: a list of references, each object restored from the snapshot it was last
 *    seen in;
 *  - **discovery**: `deletedOnly` with no list — every deleted object of that kind,
 *    optionally narrowed to a deletion window.
 *
 * The two kinds differ only in where they live, how they are addressed and what caveat
 * applies, so everything below is written once against `IDirectoryKind` and the two tool
 * entry points are thin.
 *
 * Why one request can become several jobs: a restore job carries exactly one
 * `SnapshotId`, and objects deleted at different times were last alive in different
 * snapshots. That cannot be expressed in a single job, so resolved objects are grouped by
 * snapshot and one job is scheduled per group.
 *
 * Out of scope, and staying that way: Entra policies, authentication methods,
 * conditional-access and registration campaigns. Those need the web app's multistep
 * wizard, which carries definition files and per-policy selection state.
 */
import { getBSearch } from '../../api/bsearch-api.js';
import { getConnectors } from '../../api/connectors-api.js';
import { getSnapshotVersions } from '../../api/snapshot-api.js';
import { getFullyEncodedURI } from '../../helpers/url.helper.js';
import { makeRequest } from '../../helpers/make-request.helper.js';
import { isUdtOneOf } from '../../udt/index.js';
import { logRestoreAudit, RestoreAuditError, restoreAuditOutcomeOf } from './restore-audit.helper.js';
import { normalizeUdt } from './restore-paths.helper.js';
import { fetchLatestSnaptime, restoreSnapshotItems, scheduledJobsOf } from './restore-tools.helper.js';
import {
    CLOUD_TYPES,
    ENTRA_GROUP_MAIL_META_KEY,
    ENTRA_GROUP_RELATED_NODES,
    ENTRA_GROUP_RESTORE_CAVEAT,
    ENTRA_GROUP_TYPE_META_KEY,
    ENTRA_GROUP_UDT,
    ENTRA_GROUPS_ROOT,
    ENTRA_HYBRID_MEMBERS_NOTE,
    ENTRA_HYBRID_META_KEY,
    ENTRA_UPN_META_KEY,
    ENTRA_USER_RESTORE_CAVEAT,
    ENTRA_USER_UDT,
    ENTRA_USERS_ROOT,
    MAX_ENTRA_DISCOVERY_RESULTS,
    MAX_REPORTED_CANDIDATES,
    MAX_USER_CANDIDATES
} from './restore.constants.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import type { IBSearchParams, IBsearchMeta, IFilteringParams } from '../../api/api-types/bsearch-api.js';
import type { IResolvedConnector, IRestoreItemInput, ISnapshotVersion } from './restore.interfaces.js';
import type { z } from 'zod';
import type {
    RestoreEntraGroupRequestSchema,
    RestoreEntraUserRequestSchema
} from '../../utils/schemas/requests/restore.schemas.js';

type TEntraUserParams = z.infer<typeof RestoreEntraUserRequestSchema>;
type TEntraGroupParams = z.infer<typeof RestoreEntraGroupRequestSchema>;

/** An Entra object id — the name a directory node is stored under. */
const ENTRA_OBJECT_GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Separator in a user node's `dname`: `"<display name> - <UPN>"`. Groups have no UPN half. */
const DNAME_SEPARATOR = ' - ';

/** What distinguishes one kind of directory object from another. */
interface IDirectoryKind {
    /** Singular noun used in every message. */
    label: 'user' | 'group';
    /** Where objects of this kind live. */
    root: string;
    udt: number;
    /**
     * Indexed meta keys tried as an exact match before falling back to the fuzzy name
     * search — a UPN for a user, a mail address for a group.
     */
    identityKeys: readonly string[];
    /**
     * Which field names the object in a message. A user is known by their UPN; a group by
     * its display name — its mail address is derived from the mail nickname and can be
     * something no one recognises (a real test tenant has a group whose nickname is
     * doubled, so its address reads `X_XX_X@…`).
     */
    labelBy: 'identity' | 'displayName';
    /** Extra reported fields read off the node's meta. */
    extraFields?: (meta: IBsearchMeta) => Record<string, string | undefined>;
}

const USER_KIND: IDirectoryKind = {
    label: 'user',
    root: ENTRA_USERS_ROOT,
    udt: ENTRA_USER_UDT,
    identityKeys: [ENTRA_UPN_META_KEY],
    labelBy: 'identity'
};

const GROUP_KIND: IDirectoryKind = {
    label: 'group',
    root: ENTRA_GROUPS_ROOT,
    udt: ENTRA_GROUP_UDT,
    identityKeys: [ENTRA_GROUP_MAIL_META_KEY],
    labelBy: 'displayName',
    extraFields: meta => ({ groupType: meta[ENTRA_GROUP_TYPE_META_KEY] })
};

/** One resolved directory object, before its restore snapshot is worked out. */
interface IDirectoryObject {
    /** The caller's reference, verbatim. */
    input: string;
    /** Object id, unmasked — what to pass back in place of an ambiguous name. */
    objectId: string;
    /** The indexed identity: UPN for a user, mail for a group. */
    identity?: string;
    displayName?: string;
    /** Kind-specific extras, e.g. a group's `groupType`. */
    extras: Record<string, string | undefined>;
    /** True when the object is a tombstone in the snapshot it was found in. */
    deleted: boolean;
    /** The snapshot the object last changed in — for a tombstone, when it was deleted. */
    updated?: string;
}

interface IRelatedItemCounts {
    members: number;
    owners: number;
    memberships: number;
    /** Members synced from on-premises AD, which a cloud restore cannot recreate. */
    hybridMembers: number;
}

/** An object whose restore snapshot resolved, ready to be grouped into a job. */
interface IDirectoryTarget extends IDirectoryObject {
    snapshot: ISnapshotVersion;
    /** The node as it exists in that snapshot: alive, and the item the job restores. */
    item: IRestoreItemInput;
    path: string;
    /** Groups only, and only on a dry run: what `includeRelatedItems` would touch. */
    relatedItems?: IRelatedItemCounts;
}

/** The shape both tools normalise their input into, so the engine is written once. */
interface IDirectoryRestoreParams {
    connector?: string;
    references?: string[];
    deletedOnly?: boolean;
    dryRun?: boolean;
    snaptime?: string;
    deletedFrom?: string;
    deletedTo?: string;
    comment?: string;
    includeRelatedItems?: boolean;
    overwriteExistingItems?: boolean;
}

/**
 * Deliberately **without** a `!deleted` clause unless one is asked for: a deleted object
 * is the main case here, so tombstones and live objects both have to come back.
 */
const objectNodeFilter = (kind: IDirectoryKind, extra?: string): IFilteringParams => ({
    filterType: 'filterAnd',
    AND: [`${extra ? extra + ',' : ''}udt=${kind.udt}`],
    OR: []
});

const searchObjectNodes = async (
    authConfig: IAuthConfig,
    deviceId: string,
    kind: IDirectoryKind,
    params: Pick<IBSearchParams, 'itemName' | 'searchTerms' | 'enableNameSearch' | 'count'>,
    snaptime: string,
    filter: IFilteringParams
) => {
    const { requestConfig, applyDataCallback } = getBSearch(
        authConfig.keepitGuid,
        { device: deviceId, pathRoot: kind.root, snaptime, ...params },
        filter
    );

    const response = await makeRequest(requestConfig, authConfig, applyDataCallback);

    return {
        entries: response.results.entry.filter(entry => isUdtOneOf(normalizeUdt(entry.meta.udt), [kind.udt])),
        totalResults: +response.results.totalResults || 0
    };
};

/** `"Anders Pedersen - admin@contoso.com"` -> the halves; the identity is the one with `@`. */
const parseDname = (dname?: string) => {
    if (!dname) {
        return {};
    }

    const separatorIndex = dname.lastIndexOf(DNAME_SEPARATOR);

    if (separatorIndex === -1) {
        return dname.includes('@') ? { identity: dname } : { displayName: dname };
    }

    const displayName = dname.slice(0, separatorIndex);
    const identity = dname.slice(separatorIndex + DNAME_SEPARATOR.length);

    return identity.includes('@') ? { displayName, identity } : { displayName: dname };
};

/**
 * A bsearch entry -> the fields the resolution reports. Directory attributes live directly
 * in the node's meta; `dname` is the fallback.
 */
const toDirectoryObject = (
    kind: IDirectoryKind,
    input: string,
    entry: { id: string; name: string; deleted?: boolean | string; updated?: string; meta: IBsearchMeta; }
): IDirectoryObject => {
    const fromDname = parseDname(entry.meta.dname);
    const identity = kind.identityKeys.map(key => entry.meta[key]).find(Boolean) ?? fromDname.identity;
    const displayName = entry.meta.displayname ?? fromDname.displayName;

    return {
        input,
        objectId: entry.name,
        ...identity ? { identity } : {},
        ...displayName ? { displayName } : {},
        extras: kind.extraFields?.(entry.meta) ?? {},
        deleted: entry.deleted === true,
        ...entry.updated ? { updated: entry.updated } : {}
    };
};

const labelOf = (kind: IDirectoryKind, object: IDirectoryObject) => (kind.labelBy === 'displayName'
    ? object.displayName ?? object.identity
    : object.identity ?? object.displayName) ?? object.objectId;

/**
 * Names a candidate so a human can actually choose. An address reused by a recreated
 * object gives two candidates with the *same* identity, so the deletion state and time
 * are what distinguish them — without those the list is unusable.
 */
const describeCandidate = (kind: IDirectoryKind, candidate: IDirectoryObject) => {
    const identity = labelOf(kind, candidate);
    const state = candidate.deleted
        ? `deleted ${candidate.updated ?? 'at an unknown time'}`
        : 'still live';

    return `${identity} [${state}] (${candidate.objectId})`;
};

/**
 * Resolves one reference against the directory.
 *
 * Order reflects how exact each match is: an object id is a node-name lookup, an indexed
 * identity (UPN, or a group's mail) is an exact filter, and only a display name falls
 * back to the fuzzy `dname` search that can come back ambiguous.
 */
const resolveDirectoryObject = async (
    authConfig: IAuthConfig,
    deviceId: string,
    kind: IDirectoryKind,
    input: string,
    snaptime: string
): Promise<{ object?: IDirectoryObject; candidates?: IDirectoryObject[]; }> => {
    const trimmed = input.trim();

    if (ENTRA_OBJECT_GUID_PATTERN.test(trimmed)) {
        const { entries } = await searchObjectNodes(
            authConfig,
            deviceId,
            kind,
            { itemName: getFullyEncodedURI(trimmed), count: 1 },
            snaptime,
            objectNodeFilter(kind)
        );

        return entries.length ? { object: toDirectoryObject(kind, input, entries[0]) } : {};
    }

    if (trimmed.includes('@')) {
        for (const key of kind.identityKeys) {
            const { entries } = await searchObjectNodes(
                authConfig,
                deviceId,
                kind,
                { count: MAX_USER_CANDIDATES },
                snaptime,
                objectNodeFilter(kind, `${key}=${trimmed}`)
            );

            if (entries.length === 1) {
                return { object: toDirectoryObject(kind, input, entries[0]) };
            }

            // Two objects sharing an address happens when a deleted one's address was
            // reused; the caller has to say which object id it meant.
            if (entries.length > 1) {
                return { candidates: entries.map(entry => toDirectoryObject(kind, input, entry)) };
            }
        }
    }

    const { entries } = await searchObjectNodes(
        authConfig,
        deviceId,
        kind,
        { searchTerms: getFullyEncodedURI(trimmed), enableNameSearch: 1, count: MAX_USER_CANDIDATES },
        snaptime,
        objectNodeFilter(kind)
    );

    if (!entries.length) {
        return {};
    }

    const objects = entries.map(entry => toDirectoryObject(kind, input, entry));

    if (objects.length === 1) {
        return { object: objects[0] };
    }

    const exactMatches = objects.filter(object => object.identity?.toLowerCase() === trimmed.toLowerCase());

    return exactMatches.length === 1 ? { object: exactMatches[0] } : { candidates: objects };
};

/** Every deleted object of this kind, for `deletedOnly` discovery. */
const findDeletedObjects = async (
    authConfig: IAuthConfig,
    deviceId: string,
    kind: IDirectoryKind,
    snaptime: string
) => {
    const { entries, totalResults } = await searchObjectNodes(
        authConfig,
        deviceId,
        kind,
        { count: MAX_ENTRA_DISCOVERY_RESULTS },
        snaptime,
        objectNodeFilter(kind, 'deleted')
    );

    return {
        // The `input` of a discovered object is whatever a human would have typed for it.
        objects: entries.map(entry => {
            const object = toDirectoryObject(kind, entry.name, entry);

            return { ...object, input: labelOf(kind, object) };
        }),
        totalResults
    };
};

/** The snapshot at (or first after) a timestamp — a live object's own snapshot. */
const snapshotAt = async (authConfig: IAuthConfig, deviceId: string, start: string) => {
    const { requestConfig, applyDataCallback } = getSnapshotVersions(authConfig.keepitGuid, deviceId, {
        start: new Date(start).toISOString(),
        span: 'P1D',
        count: 1
    });
    const [snapshot] = await makeRequest(requestConfig, authConfig, applyDataCallback);

    return snapshot;
};

/**
 * The snapshot strictly before a timestamp — for a tombstone, the last one the object was
 * alive in. `reverse` requires a `span`, and returns nothing when the timestamp is itself
 * the earliest retained snapshot, which is exactly the "deleted before retention" case.
 */
const snapshotBefore = async (authConfig: IAuthConfig, deviceId: string, start: string) => {
    const { requestConfig, applyDataCallback } = getSnapshotVersions(authConfig.keepitGuid, deviceId, {
        start: new Date(start).toISOString(),
        span: 'P1Y',
        count: 1,
        reverse: true
    });
    const [snapshot] = await makeRequest(requestConfig, authConfig, applyDataCallback);

    return snapshot;
};

/**
 * Re-reads the object in the snapshot the restore will use, accepting it only if it is
 * present and not a tombstone there.
 *
 * This is what makes the snapshot arithmetic trustworthy: rather than believing the
 * reverse-range result, the object is confirmed to exist, alive, in the snapshot whose id
 * goes into the job.
 */
const fetchLiveNodeAt = async (
    authConfig: IAuthConfig,
    deviceId: string,
    kind: IDirectoryKind,
    objectId: string,
    snaptime: string
) => {
    const { entries } = await searchObjectNodes(
        authConfig,
        deviceId,
        kind,
        { itemName: getFullyEncodedURI(objectId), count: 1 },
        snaptime,
        objectNodeFilter(kind, '!deleted')
    );

    return entries[0] as unknown as IRestoreItemInput | undefined;
};

/**
 * What `includeRelatedItems` would actually touch, counted for the dry run.
 *
 * Hybrid members are counted separately because a cloud restore cannot recreate an
 * on-premises-synced account — without that number, "the members will be restored" is a
 * promise the restore may not keep.
 */
const countRelatedItems = async (
    authConfig: IAuthConfig,
    deviceId: string,
    objectId: string,
    snaptime: string
): Promise<IRelatedItemCounts> => {
    const countAt = async (node: string, filter?: IFilteringParams) => {
        const { requestConfig, applyDataCallback } = getBSearch(
            authConfig.keepitGuid,
            {
                device: deviceId,
                pathRoot: getFullyEncodedURI(`${ENTRA_GROUPS_ROOT}/${objectId}/${node}`),
                snaptime,
                count: 1
            },
            filter
        );

        try {
            const response = await makeRequest(requestConfig, authConfig, applyDataCallback);

            return +response.results.totalResults || 0;
        } catch {
            // A group with no such container at all — not an error, just nothing to count.
            return 0;
        }
    };

    const [members, owners, memberships, hybridMembers] = await Promise.all([
        ...ENTRA_GROUP_RELATED_NODES.map(node => countAt(node)),
        countAt('Members', { filterType: 'filterAnd', AND: [`${ENTRA_HYBRID_META_KEY}=1`], OR: [] })
    ]);

    return { members, owners, memberships, hybridMembers };
};

/**
 * Works out which snapshot a single object is restored from, and returns the live node.
 *
 * A tombstone resolves to the snapshot before the deletion was recorded; a live object to
 * the snapshot it last changed in. Either way the node is re-read there.
 */
const resolveRestoreSnapshot = async (
    authConfig: IAuthConfig,
    deviceId: string,
    kind: IDirectoryKind,
    object: IDirectoryObject
): Promise<{ target?: IDirectoryTarget; problem?: string; }> => {
    const label = labelOf(kind, object);

    if (!object.updated) {
        return {
            problem: `${label} (${object.objectId}) carries no snapshot timestamp, so the snapshot to restore `
                + 'from cannot be determined.'
        };
    }

    const snapshot = object.deleted
        ? await snapshotBefore(authConfig, deviceId, object.updated)
        : await snapshotAt(authConfig, deviceId, object.updated);

    if (!snapshot?.root) {
        return {
            problem: object.deleted
                ? `${label} was already deleted in the earliest retained snapshot (${object.updated}), so no backup `
                + `holds the live ${kind.label}. It cannot be restored from this connector; the Entra ID recycle bin `
                + 'is the only option, and only within Microsoft\'s own 30-day window.'
                : `No snapshot with a restorable id was found for ${label} at ${object.updated}.`
        };
    }

    const item = await fetchLiveNodeAt(authConfig, deviceId, kind, object.objectId, snapshot.tstamp);

    if (!item) {
        return {
            problem: `${label} is not present as a live object in the ${snapshot.tstamp} snapshot, so there is `
                + 'nothing to restore from it.'
        };
    }

    return {
        target: {
            ...object,
            snapshot,
            item,
            path: `${kind.root}/${item.id.split('/').pop()}`
        }
    };
};

/** Resolves the connector, insisting on azure-ad and naming the mistake when it is not. */
const resolveEntraConnector = (
    ref: string | undefined,
    connectors: IResolvedConnector[]
): IResolvedConnector => {
    const entra = connectors.filter(connector => connector.type === CLOUD_TYPES.AZURE_AD);
    const describe = (connector: IResolvedConnector) => `"${connector.name}" (${connector.guid}, ${connector.type})`;
    /** Keep tool output to the same three fields `resolveConnector` returns. */
    const narrow = (connector: IResolvedConnector): IResolvedConnector =>
        ({ guid: connector.guid, name: connector.name, type: connector.type });
    const trimmed = ref?.trim();

    if (!trimmed) {
        if (entra.length === 1) {
            return narrow(entra[0]);
        }

        throw new RestoreAuditError(entra.length
            ? `This account has ${entra.length} Entra ID connectors — name the one to restore into: `
            + `${entra.map(describe).join(', ')}.`
            : 'This account has no accessible azure-ad (Entra ID) connector, so no directory objects are backed up.',
        'refused');
    }

    // An exact guid or name wins over the partial matches it is inevitably a prefix of;
    // failing that, match a name substring or a guid prefix, since guids are long enough
    // that callers routinely quote only the first block. Ambiguity is refused either way.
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
            + (entra.length
                ? `Entra ID connectors on this account: ${entra.map(describe).join(', ')}.`
                : 'This account has no accessible azure-ad (Entra ID) connector.'),
            'not_found'
        );
    }

    const entraMatches = matches.filter(connector => connector.type === CLOUD_TYPES.AZURE_AD);

    if (!entraMatches.length) {
        // The common mistake: reaching for the Microsoft 365 connector, which backs up the
        // content and knows nothing about the directory object.
        const isO365 = matches.some(connector => connector.type === CLOUD_TYPES.OFFICE365);

        throw new RestoreAuditError(
            `"${trimmed}" matches ${matches.map(describe).join(', ')}, none of which is an azure-ad connector. `
            + (isO365
                ? 'That is the Microsoft 365 connector — it backs up mailboxes, OneDrive, SharePoint and group '
                + 'content, not the Entra ID directory object. The directory object lives on the tenant\'s '
                + 'azure-ad connector. '
                : '')
            + (entra.length ? `Entra ID connectors: ${entra.map(describe).join(', ')}.` : ''),
            'refused'
        );
    }

    if (entraMatches.length > 1) {
        throw new RestoreAuditError(
            `"${trimmed}" matches several Entra ID connectors — pass the guid of the one you mean: `
            + `${entraMatches.map(describe).join(', ')}.`,
            'refused'
        );
    }

    return narrow(entraMatches[0]);
};

/** Groups resolved targets by the snapshot they read from — one job per group. */
const groupBySnapshot = (targets: IDirectoryTarget[]) =>
    [...targets.reduce((groups, target) => {
        const existing = groups.get(target.snapshot.root);

        if (existing) {
            existing.push(target);
        } else {
            groups.set(target.snapshot.root, [target]);
        }

        return groups;
    }, new Map<string, IDirectoryTarget[]>()).values()];

const reportTarget = (target: IDirectoryTarget) => ({
    input: target.input,
    objectId: target.objectId,
    ...target.identity ? { identity: target.identity } : {},
    ...target.displayName ? { displayName: target.displayName } : {},
    ...target.extras,
    wasDeleted: target.deleted,
    path: target.path,
    snapshotId: target.snapshot.root,
    snapshotTimestamp: target.snapshot.tstamp,
    ...target.relatedItems ? { relatedItems: target.relatedItems } : {}
});

interface IDirectoryJob {
    jobId: string;
    snapshotId: string;
    snapshotTimestamp: string;
    objects: ReturnType<typeof reportTarget>[];
    paths: string[];
}

/**
 * The shared engine: resolve, group by snapshot, then either report (dry run) or schedule
 * one job per snapshot.
 */
const restoreDirectoryObjects = async (
    authConfig: IAuthConfig,
    kind: IDirectoryKind,
    action: string,
    params: IDirectoryRestoreParams,
    caveat: string
) => {
    const user = authConfig.keepitGuid;
    let source = params.connector ? `connector ${params.connector}` : 'connector unresolved';

    try {
        const connectorsRequest = getConnectors(authConfig.keepitGuid);
        const connectors = await makeRequest(
            connectorsRequest.requestConfig,
            authConfig,
            connectorsRequest.applyDataCallback
        );
        const connector = resolveEntraConnector(params.connector, connectors);
        source = `${connector.name} (${connector.guid})`;

        const snaptime = params.snaptime ?? await fetchLatestSnaptime(authConfig, connector.guid);

        if (!snaptime) {
            throw new RestoreAuditError(
                `Connector "${connector.name}" has no completed snapshot to read the directory from.`,
                'not_found'
            );
        }

        const isDiscovery = !params.references?.length;
        const problems: string[] = [];
        let resolved: IDirectoryObject[] = [];
        let discoveredTotal = 0;

        if (isDiscovery) {
            const discovery = await findDeletedObjects(authConfig, connector.guid, kind, snaptime);
            discoveredTotal = discovery.totalResults;
            resolved = discovery.objects;

            // The window narrows on the deletion time, which is what `updated` records.
            if (params.deletedFrom || params.deletedTo) {
                const from = params.deletedFrom ? Date.parse(params.deletedFrom) : undefined;
                const to = params.deletedTo ? Date.parse(params.deletedTo) : undefined;

                resolved = resolved.filter(candidate => {
                    const deletedAt = candidate.updated ? Date.parse(candidate.updated) : undefined;

                    return deletedAt !== undefined
                        && (from === undefined || deletedAt >= from)
                        && (to === undefined || deletedAt <= to);
                });
            }
        } else {
            for (const reference of params.references ?? []) {
                const resolution = await resolveDirectoryObject(authConfig, connector.guid, kind, reference, snaptime);

                if (resolution.object) {
                    resolved.push(resolution.object);
                    continue;
                }

                if (resolution.candidates?.length) {
                    // An address reused by a recreated object matches both. When the caller
                    // said deletedOnly, only one of them is a candidate at all — so
                    // narrowing first turns a dead end into a resolution.
                    const narrowed = params.deletedOnly
                        ? resolution.candidates.filter(candidate => candidate.deleted)
                        : resolution.candidates;

                    if (narrowed.length === 1) {
                        resolved.push(narrowed[0]);
                        continue;
                    }

                    const named = narrowed.slice(0, MAX_REPORTED_CANDIDATES);
                    problems.push(
                        `"${reference}" matches ${narrowed.length} directory objects — retry with one of these `
                        + `object ids: ${named.map(candidate => describeCandidate(kind, candidate)).join(', ')}`
                        + `${narrowed.length > named.length ? `, and ${narrowed.length - named.length} more` : ''}.`
                    );
                    continue;
                }

                problems.push(
                    `"${reference}" was not found in the ${snaptime} snapshot of "${connector.name}", `
                    + `either as a live or as a deleted ${kind.label}.`
                );
            }

            if (params.deletedOnly) {
                resolved
                    .filter(candidate => !candidate.deleted)
                    .forEach(candidate => problems.push(
                        `${labelOf(kind, candidate)} still exists in the directory, and deletedOnly was set.`
                    ));
                resolved = resolved.filter(candidate => candidate.deleted);
            }
        }

        const targets: IDirectoryTarget[] = [];

        for (const candidate of resolved) {
            const { target, problem } = await resolveRestoreSnapshot(authConfig, connector.guid, kind, candidate);

            if (target) {
                targets.push(target);
            } else if (problem) {
                problems.push(problem);
            }
        }

        // Discovery defaults to a dry run: "restore every deleted object" is not something
        // to do just because the list came back non-empty. Named mode restores unless asked
        // not to.
        const isDryRun = params.dryRun ?? isDiscovery;
        const groups = groupBySnapshot(targets);

        // The preview costs four requests per group, so it only runs while it can still
        // change the caller's mind.
        if (isDryRun && kind.label === 'group' && params.includeRelatedItems) {
            await Promise.all(targets.map(async target => {
                target.relatedItems = await countRelatedItems(
                    authConfig,
                    connector.guid,
                    target.item.id.split('/').pop() ?? target.objectId,
                    target.snapshot.tstamp
                );
            }));
        }

        const hybridTotal = targets.reduce((sum, target) => sum + (target.relatedItems?.hybridMembers ?? 0), 0);
        const buildResult = (jobs: IDirectoryJob[], dryRun: boolean) => ({
            connector,
            kind: kind.label,
            mode: isDiscovery ? 'discovery' : 'named',
            dryRun,
            snapshotTimestamp: snaptime,
            objects: targets.map(reportTarget),
            objectCount: targets.length,
            jobCount: dryRun ? groups.length : jobs.length,
            jobs,
            ...isDiscovery ? { deletedObjectsFound: discoveredTotal } : {},
            ...problems.length ? { problems } : {}
        });

        if (isDryRun) {
            logRestoreAudit({
                action,
                user,
                source,
                target: 'dry run',
                outcome: 'submitted',
                detail: `dry run; ${targets.length} ${kind.label}(s) resolvable across ${groups.length} snapshot(s)`
            });

            return {
                result: buildResult([], true),
                success: true,
                messages: [
                    isDiscovery
                        ? `Found ${discoveredTotal} deleted ${kind.label} object(s) on "${connector.name}"; `
                        + `${targets.length} can be restored from backup, and would take ${groups.length} job(s).`
                        : `${targets.length} of ${params.references?.length ?? 0} requested ${kind.label}(s) can be `
                        + `restored on "${connector.name}", in ${groups.length} job(s).`,
                    ...problems,
                    'Nothing was scheduled — this was a dry run. Re-run with dryRun false to restore.',
                    ...hybridTotal ? [ENTRA_HYBRID_MEMBERS_NOTE] : [],
                    caveat
                ]
            };
        }

        if (!targets.length) {
            throw new RestoreAuditError(
                `No Entra ID ${kind.label} object could be resolved for restore on "${connector.name}". `
                + problems.join(' '),
                problems.length ? 'refused' : 'not_found'
            );
        }

        // Named mode refuses a partially-resolvable request: a directory restore writes to
        // production, and quietly restoring some of the named objects is worse than an
        // error the caller can correct and repeat.
        if (!isDiscovery && problems.length) {
            throw new RestoreAuditError(
                `Refusing to restore — ${problems.length} of ${params.references?.length ?? 0} requested `
                + `${kind.label}(s) could not be resolved on "${connector.name}": ${problems.join(' ')}`,
                'refused'
            );
        }

        const jobs: IDirectoryJob[] = [];

        for (const group of groups) {
            const [first] = group;
            const restore = await restoreSnapshotItems(authConfig, {
                device: connector.guid,
                items: group.map(entry => entry.item),
                snaptime: first.snapshot.tstamp,
                ...params.comment ? { comment: params.comment } : {},
                // Entra multistep options, exactly as the web app's wizard sends them:
                // overwrite is only meaningful when related items are included.
                ...params.includeRelatedItems !== undefined
                    ? {
                        azureRestoreRelatedItems: params.includeRelatedItems,
                        azureOverwriteExistingItems: params.includeRelatedItems
                            && (params.overwriteExistingItems ?? false)
                    }
                    : {}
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
            action,
            user,
            source,
            target: 'InPlace',
            outcome: 'submitted',
            detail: `${jobs.map(job => `jobId ${job.jobId}`).join(', ')}; ${targets.length} ${kind.label} object(s)`
        });

        return {
            result: buildResult(jobs, false),
            success: true,
            messages: [
                `Scheduled ${jobs.length} Entra ID ${kind.label} restore job(s) on "${connector.name}" for `
                + `${targets.length} ${kind.label} object(s)`
                + `${jobs.length > 1 ? ' — one per snapshot, because the objects were last alive at different times' : ''}: `
                + `${jobs.map(job => `${job.jobId} (${job.objects.length} from ${job.snapshotTimestamp})`).join(', ')}.`,
                ...problems,
                ...targets.some(target => target.deleted) ? [caveat] : [],
                'Track progress with get_active_jobs, then call check_restore_outcome with each jobId to confirm '
                + 'what was actually restored before reporting success.'
            ]
        };
    } catch (error) {
        logRestoreAudit({
            action,
            user,
            source,
            outcome: restoreAuditOutcomeOf(error),
            detail: (error as Error).message
        });
        throw error;
    }
};

export const restoreEntraUser = (authConfig: IAuthConfig, params: TEntraUserParams) =>
    restoreDirectoryObjects(authConfig, USER_KIND, 'restore_entra_user', {
        ...params,
        references: params.users
    }, ENTRA_USER_RESTORE_CAVEAT);

export const restoreEntraGroup = (authConfig: IAuthConfig, params: TEntraGroupParams) =>
    restoreDirectoryObjects(authConfig, GROUP_KIND, 'restore_entra_group', {
        ...params,
        references: params.groups
    }, ENTRA_GROUP_RESTORE_CAVEAT);
