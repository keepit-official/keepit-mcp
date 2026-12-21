/**
 * Browsing-level selective restore (`srestore`) — the MCP equivalent of the web app's
 * single-item / multi-select restore in the browsing view.
 *
 * Flow, identical to KeepitWebApp `restore()` in
 * `app/src/components/restore/browsing-restore.helper.ts`:
 *   1. resolve the snapshot (`PUT /history/range`) → `SnapshotId`
 *   2. expand every selected item into container paths (may hit bsearch for attachments)
 *   3. `POST /jobs` with a single `srestore` job carrying all paths
 *
 * NOT covered here (they build a different `Rules` payload and carry multistep UI state):
 * the per-connector restore wizards — Azure/Entra, Salesforce records, SharePoint sites,
 * Google Workspace, Zendesk tickets, Dynamics.
 */
import { createJob } from '../../api/jobs-api.js';
import { generateXmlBody } from '../../helpers/xml-helper.js';
import { getConnectors, getDeviceAttribute } from '../../api/connectors-api.js';
import { getLatestImportedSnapshot, getLatestSnapshot, getSnapshotVersions } from '../../api/snapshot-api.js';
import { logger } from '../../logger/logger.js';
import { makeRequest, MakeRequestErrorException } from '../../helpers/make-request.helper.js';
import { maskNodeName } from '../../helpers/encode.helper.js';
import { isUdtOneOf, UDTO365, UDTSF } from '../../udt/index.js';
import {
    findMissingItems,
    findRunningRestoreJob,
    getItemRestorability,
    getMultiselectBlocker
} from './restore-availability.helper.js';
import {
    filterNestedItems,
    getConnectorGuidFromItemId,
    getItemPath,
    getSingleItemPaths,
    normalizeUdt
} from './restore-paths.helper.js';
import { batchPathsForRestore } from './restore-batch.helper.js';
import { logRestoreAudit, RestoreAuditError, restoreAuditOutcomeOf } from './restore-audit.helper.js';
import { expandItemsWithFileVersions } from './restore-versions.helper.js';
import {
    CLOUD_TYPES,
    RESTORE_JOB_ORIGIN,
    SF_DEFAULT_ENVIRONMENT,
    SF_ENVIRONMENT_ATTRIBUTE
} from './restore.constants.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import type {
    ICreateJobBody,
    IResolvedConnector,
    IRestoreItemInput,
    IRestoreRules, IRestoreSnapshotItemsResult,
    ISfRestoreRecords,
    ISnapshotVersion
} from './restore.interfaces.js';
import type { z } from 'zod';
import type {
    CheckRestoreAvailabilityRequestSchema,
    RestoreSnapshotItemsRequestSchema
} from '../../utils/schemas/requests/restore.schemas.js';

type TCheckAvailabilityParams = z.infer<typeof CheckRestoreAvailabilityRequestSchema>;
type TRestoreItemsParams = z.infer<typeof RestoreSnapshotItemsRequestSchema>;

/** Item ids embed their connector guid; refuse a selection that spans connectors. */
export const assertItemsBelongToConnector = (deviceId: string, items: IRestoreItemInput[]) => {
    const foreign = items.filter(item => getConnectorGuidFromItemId(item.id) !== deviceId);

    if (foreign.length) {
        throw new RestoreAuditError(
            `These item ids do not belong to connector ${deviceId}: ${foreign.map(item => item.id).join(', ')}. `
            + 'Pass items exactly as returned by search_snapshot_data for this connector.',
            'refused'
        );
    }
};

export const resolveConnector = async (
    authConfig: IAuthConfig,
    deviceId: string
): Promise<IResolvedConnector> => {
    const { requestConfig, applyDataCallback } = getConnectors(authConfig.keepitGuid);
    const connectors = await makeRequest(requestConfig, authConfig, applyDataCallback);
    const connector = connectors.find(candidate => candidate.guid === deviceId);

    if (!connector) {
        throw new RestoreAuditError(
            `Connector ${deviceId} was not found or is not accessible for this account.`,
            'not_found'
        );
    }

    return { guid: connector.guid, name: connector.name, type: connector.type };
};

/**
 * Latest snapshot time for a connector, **including imported/migrated snapshots**.
 * The webapp's restore flows default to `history/latest_imported` (`getLatestSnapshot`
 * in `app/src/api/device-api.ts` has `imported = true`), so a connector whose data was
 * migrated onto the platform still resolves a restorable snapshot. `history/latest` is
 * kept as a fallback for backends where `latest_imported` is unavailable.
 */
export const fetchLatestSnaptime = async (authConfig: IAuthConfig, deviceId: string): Promise<string | undefined> => {
    try {
        const importedRequest = getLatestImportedSnapshot(authConfig.keepitGuid, deviceId);
        const imported = await makeRequest(importedRequest.requestConfig, authConfig, importedRequest.applyDataCallback);

        if (imported?.tstamp) {
            return imported.tstamp;
        }
    } catch (error) {
        if (!(error instanceof MakeRequestErrorException && error.code === 404)) {
            throw error;
        }
    }

    const latestRequest = getLatestSnapshot(authConfig.keepitGuid, deviceId);
    const latest = await makeRequest(latestRequest.requestConfig, authConfig, latestRequest.applyDataCallback);

    return latest?.tstamp;
};

/**
 * Resolves the snapshot the restore reads from. Webapp: `getSnapshotVersionParams` +
 * `getSingleVersion` — payload kept byte-identical, `reverse` only for a deleted item,
 * which is looked up backwards from the snapshot in which it last changed. Everything else
 * uses the selected (or latest) snapshot time and searches forward.
 *
 * The forward search answers "first snapshot at or *after* `start`". The webapp can rely on
 * that because its picker only ever submits a timestamp that already is a snapshot, where
 * the direction cannot matter. The MCP takes any ISO timestamp, so an explicit `snaptime`
 * falling between two snapshots used to resolve the *later* one and restore a state newer
 * than asked for (2025-11-16T12:00:00Z → 2025-11-16T15:44:34Z). It is now rejected rather
 * than rounded, which needs no extra request and no `reverse` — do NOT add `reverse` to the
 * non-deleted branch, it is deleted-items-only exactly as in the webapp.
 *
 * Also returns `browsingSnaptime` — the selected-or-latest snapshot time the web app feeds
 * into follow-up bsearch queries (attachment lookups, version expansion), which for a
 * deleted item differs from the range-query start.
 */
export const resolveSnapshot = async (
    authConfig: IAuthConfig,
    deviceId: string,
    items: IRestoreItemInput[],
    snaptime?: string
): Promise<{ snapshot: ISnapshotVersion; browsingSnaptime: string; }> => {
    // All items in one selection come from a single snapshot, so the first one decides.
    const [firstItem] = items;

    let browsingSnaptime = snaptime;

    if (!browsingSnaptime) {
        browsingSnaptime = await fetchLatestSnaptime(authConfig, deviceId);
    }

    const start = firstItem.deleted ? firstItem.updated : browsingSnaptime;

    if (!start || !browsingSnaptime) {
        throw new RestoreAuditError(
            `Could not determine which snapshot to restore from for connector ${deviceId}. `
            + 'Pass an explicit snaptime.',
            'not_found'
        );
    }

    const { requestConfig, applyDataCallback } = getSnapshotVersions(authConfig.keepitGuid, deviceId, {
        start: new Date(start).toISOString(),
        span: 'P1Y',
        count: 1,
        ...firstItem.deleted ? { reverse: true } : {}
    });

    const [snapshot] = await makeRequest(requestConfig, authConfig, applyDataCallback);

    if (!snapshot?.root) {
        // Only the deleted branch searches backwards, so only it can say "at or before".
        throw new Error(
            firstItem.deleted
                ? `No snapshot with a restorable id was found at or before ${start}.`
                : `No snapshot with a restorable id was found at or after ${start} on connector `
                    + `${deviceId}. Use get_snapshot_range to see which snapshots are available.`
        );
    }

    // The range query runs forward, so it answers "first snapshot at or AFTER start". When
    // the caller named a `snaptime` that is not itself a snapshot, that is a later snapshot
    // than they asked for — restoring it would silently undo less than requested. Refuse
    // instead of guessing: a `snaptime` is only meaningful if it identifies a snapshot,
    // which is the same contract the webapp's picker enforces by construction.
    if (snaptime && !firstItem.deleted && snapshot.tstamp
        && new Date(snapshot.tstamp).getTime() !== new Date(snaptime).getTime()) {
        throw new Error(
            `snaptime ${snaptime} is not a snapshot on connector ${deviceId} — the nearest one `
            + `at or after it is ${snapshot.tstamp}, and restoring that would apply a state `
            + 'newer than requested. Pass a timestamp returned by get_snapshot_range or '
            + 'get_latest_snapshot.'
        );
    }

    return { snapshot, browsingSnaptime };
};

export interface ISnapshotGroup {
    snapshot: ISnapshotVersion;
    items: IRestoreItemInput[];
}

/**
 * One restore snapshot per item, grouped — because one `srestore` job carries exactly one
 * SnapshotId (adopted from KART's `groupItemsBySnapshot`). Live items all share the
 * browse snapshot (the caller's `snaptime`, or the latest), so an all-live selection
 * behaves exactly as before: one group, same snapshot, same refusals. Each deleted item
 * restores from the snapshot strictly BEFORE its deletion was recorded (its `updated`),
 * so items deleted on different days land in different groups. Group order follows the
 * first occurrence in the selection; item order within a group is preserved.
 *
 * Resolution itself is delegated to `resolveSnapshot` one representative item at a time,
 * so every message and edge case (inexact caller snaptime refused, deleted-before-
 * earliest-retained, missing `updated`) stays byte-identical with the single-snapshot
 * behaviour.
 */
export const resolveSnapshotGroups = async (
    authConfig: IAuthConfig,
    deviceId: string,
    items: IRestoreItemInput[],
    snaptime?: string
): Promise<{ groups: ISnapshotGroup[]; browsingSnaptime: string; }> => {
    const browsingSnaptime = snaptime ?? await fetchLatestSnaptime(authConfig, deviceId);

    if (!browsingSnaptime) {
        throw new RestoreAuditError(
            `Could not determine which snapshot to restore from for connector ${deviceId}. `
            + 'Pass an explicit snaptime.',
            'not_found'
        );
    }

    // One range lookup per distinct restore point: a single one for every live item, one
    // per distinct deletion time for tombstones (items deleted in the same backup run
    // share it).
    const snapshotCache = new Map<string, ISnapshotVersion>();
    const groups = new Map<string, ISnapshotGroup>();

    for (const item of items) {
        const cacheKey = item.deleted ? `deleted:${item.updated ?? ''}` : 'live';
        let snapshot = snapshotCache.get(cacheKey);

        if (!snapshot) {
            // Live items pass the caller's snaptime through so the exact-snapshot check
            // still fires; deleted items resolve from their own `updated`, for which
            // `resolveSnapshot` only needs the browse time.
            ({ snapshot } = await resolveSnapshot(
                authConfig,
                deviceId,
                [item],
                item.deleted ? browsingSnaptime : snaptime ?? browsingSnaptime
            ));
            snapshotCache.set(cacheKey, snapshot);
        }

        const group = groups.get(snapshot.root);

        if (group) {
            group.items.push(item);
        } else {
            groups.set(snapshot.root, { snapshot, items: [item] });
        }
    }

    return { groups: [...groups.values()], browsingSnaptime };
};

/**
 * The jobs a `restoreSnapshotItems` result names, flattened to one shape: a single-job
 * result carries its snapshot at the top level, a split result carries it per job row.
 * For the thin restore layers (Entra/SharePoint/M365), which delegate one snapshot at a
 * time and read the scheduled job back.
 */
export const scheduledJobsOf = (
    result: IRestoreSnapshotItemsResult
): { jobId: string; snapshotId: string; snapshotTimestamp: string; }[] =>
    result.jobs
        ?? (result.jobId && result.snapshotId && result.snapshotTimestamp
            ? [{ jobId: result.jobId, snapshotId: result.snapshotId, snapshotTimestamp: result.snapshotTimestamp }]
            : []);

/**
 * SharePoint file/item-version paths. Ported from `generateSPPaths`
 * (`app/src/components/restore/share-point-restore.helper.ts`) — when a SharePoint
 * versions mode is requested the normal per-item expansion is bypassed entirely.
 */
const generateSharePointVersionPaths = (
    restoreSPVersions: string,
    items: IRestoreItemInput[]
): string[] => {
    const VERSION_UDTS: readonly number[] = [
        UDTO365.RESTListItemVersion,
        UDTO365.MSGDocLibFileVersion,
        UDTO365.MSGDocLibFilePropertiesVersion
    ];

    const paths = restoreSPVersions === 'RecreateDocument'
        ? items.map(item => `${getItemPath(item.id)}/${maskNodeName(item.name)}`)
        : items.reduce<string[]>((acc, item) => {
            if (!isUdtOneOf(normalizeUdt(item.meta.udt), VERSION_UDTS)) {
                acc.push(`${getItemPath(item.id)}/${maskNodeName(item.name)}`);
            }

            return acc;
        }, []);

    const permissionsPaths = items.reduce<string[]>((acc, item) => {
        if (item.meta.logical_item_parts) {
            acc.push(item.meta.logical_item_parts);
        }

        return acc;
    }, []);

    return [...paths, ...new Set(permissionsPaths)];
};

/**
 * Salesforce record selections are restored via `Rules.RestoreRecords` instead of
 * `RestorePaths`. Ported from `getSObjectsWithRelatedRecords`
 * (`app/src/components/restore/connectors/salesforce/sf-multiselect-restore.helper.ts`):
 * the SObject name is the third segment of the item's parent path, the record entries
 * are the item names (record ids).
 */
export const buildSfRestoreRecords = (items: IRestoreItemInput[]): ISfRestoreRecords => {
    const sObjects = items.reduce<ISfRestoreRecords['SObject']>((acc, item) => {
        // Presence of the object name is guaranteed by the request schemas.
        const objectName = getItemPath(item.id).split('/')[2];
        const existing = acc.find(sObject => sObject.Name === objectName);

        if (existing) {
            existing.IncludeRecords.Record.push(item.name);
        } else {
            acc.push({
                Name: objectName,
                IncludeRecords: { Record: [item.name] }
            });
        }

        return acc;
    }, []);

    return { SObject: sObjects };
};

/**
 * Every Salesforce restore carries the org environment type on
 * `Rules.EnvironmentRestoreInfo`. In-place restores use the same value for source and
 * target, read from the `sf_environment_type` device attribute with the webapp's
 * `production` fallback (`SfSimpleRestore.restoreItemHandler`).
 */
export const resolveSfEnvironmentInfo = async (
    authConfig: IAuthConfig,
    deviceId: string
): Promise<NonNullable<IRestoreRules['EnvironmentRestoreInfo']>> => {
    let environmentType = SF_DEFAULT_ENVIRONMENT;

    try {
        const { requestConfig, applyDataCallback } = getDeviceAttribute(
            authConfig.keepitGuid,
            deviceId,
            SF_ENVIRONMENT_ATTRIBUTE
        );
        const value = await makeRequest(requestConfig, authConfig, applyDataCallback);

        if (typeof value === 'string' && value) {
            environmentType = value;
        }
    } catch {
        // Attribute missing or unreadable — the webapp falls back to 'production' too.
    }

    return {
        SourceEnvironmentType: environmentType,
        TargetEnvironmentType: environmentType
    };
};

export const buildRestoreRules = (paths: string[], params: TRestoreItemsParams): IRestoreRules => {
    const rules: IRestoreRules = {
        Mode: {
            FolderRestoreMode: params.folderRestoreMode ?? 'DeltaAppend',
            FileConflictResolutionMode: 'Restore',
            Method: params.restoreToFolder ? 'ToFolder' : 'InPlace'
        },
        RestorePaths: { Path: paths }
    };

    // OneDrive / SharePoint item-version handling. `versionsModeKey` selects which of the
    // two rule keys the mode lands under; the webapp defaults it to OneDriveRestoreMode.
    if (params.restoreVersion) {
        const versionsModeKey = params.versionsModeKey ?? 'OneDriveRestoreMode';
        rules[versionsModeKey] = { [params.restoreVersion]: {} } as IRestoreRules['OneDriveRestoreMode'];
    }

    if (params.restoreSPVersions) {
        rules.SharePointRestoreMode = { [params.restoreSPVersions]: {} } as IRestoreRules['SharePointRestoreMode'];
    }

    // Dynamics 365 records: the webapp sends the flag both ways ('true'/'false') whenever
    // the Dynamics file-restore dialog was used, so presence — not truth — gates it here.
    if (params.restoreRelated !== undefined) {
        rules.RestoreRelated = String(params.restoreRelated);
    }

    // The webapp carries these as two separate structures (term store via an inline
    // `options` object, drive permissions via `restoreOptionsConfig`) that never co-occur;
    // merging them into one Options node is equivalent on the wire.
    const options = {
        ...params.restoreLocalTermStore ? { RestoreCategories: { LocalTermStore: {} } } : {},
        ...params.includeDrivePermissions !== undefined
            ? { IncludeDrivePermissions: String(params.includeDrivePermissions) }
            : {}
    };
    if (Object.keys(options).length) {
        rules.Options = options;
    }

    // Zendesk tickets: tags are only sent when at least one was chosen.
    if (params.zendeskTicketTags?.length) {
        rules.RestoreOptions = {
            Tickets: {
                IncludeTags: {
                    Tag: params.zendeskTicketTags
                }
            }
        };
    }

    return rules;
};

/**
 * Read-only pre-flight. Answers "may these items be restored, and is a restore already
 * running for them?" without scheduling anything.
 */
export const checkRestoreAvailability = async (
    authConfig: IAuthConfig,
    params: TCheckAvailabilityParams
) => {
    try {
        const items = params.items as IRestoreItemInput[];

        assertItemsBelongToConnector(params.device, items);

        const connector = await resolveConnector(authConfig, params.device);

        const verdicts = items.map(item => getItemRestorability(connector.type, item));
        const restorable = verdicts.filter(verdict => verdict.restorable);
        const selectionBlocker = getMultiselectBlocker(items);

        const activeRestoreJob = params.checkActiveJobs === false
            ? undefined
            : await findRunningRestoreJob(authConfig, params.device, items, new Date());

        const messages = [
            `${restorable.length} of ${items.length} item(s) can be restored on "${connector.name}" (${connector.type}).`,
            ...selectionBlocker ? [selectionBlocker] : [],
            ...activeRestoreJob
                ? [`A restore job (${activeRestoreJob.guid}) covering one of these paths is already running. Restoring again will re-run it.`]
                : []
        ];

        return {
            result: {
                connector,
                items: verdicts,
                restorableCount: restorable.length,
                canRestoreSelection: restorable.length === items.length && !selectionBlocker,
                ...selectionBlocker ? { selectionBlocker } : {},
                ...activeRestoreJob
                    ? {
                        activeRestoreJob: {
                            guid: activeRestoreJob.guid,
                            description: activeRestoreJob.description,
                            started: activeRestoreJob.started ?? activeRestoreJob.scheduled
                        }
                    }
                    : {}
            },
            success: true,
            messages
        };
    } catch (error) {
        logger.error(`[CHECK_RESTORE_AVAILABILITY] Error checking restorability on ${params.device}`, error);
        throw error;
    }
};

/**
 * Schedules the restore. Refuses the whole selection if any item is not restorable —
 * the model is expected to call `check_restore_availability` first and drop the rest.
 */
export const restoreSnapshotItems = async (
    authConfig: IAuthConfig,
    params: TRestoreItemsParams
) => {
    const action = 'restore_snapshot_items';
    const user = authConfig.keepitGuid;
    // Progressively enriched as the connector and snapshot resolve, so the audit line
    // carries whatever was known at the point the attempt ended.
    let source = `connector ${params.device}`;
    let target: string | undefined;

    try {
        const inputItems = params.items as IRestoreItemInput[];

        assertItemsBelongToConnector(params.device, inputItems);

        const connector = await resolveConnector(authConfig, params.device);
        source = `${connector.name} (${connector.guid})`;

        const blocked = inputItems
            .map(item => getItemRestorability(connector.type, item))
            .filter(verdict => !verdict.restorable);

        if (blocked.length) {
            throw new RestoreAuditError(
                'Refusing to restore — some selected items are not restorable: '
                + blocked.map(verdict => `${verdict.id} (${verdict.reason})`).join('; '),
                'refused'
            );
        }

        // The Global Term Store multiselect blocker is enforced by
        // RestoreSnapshotItemsRequestSchema before the handler runs.

        // A recursive search can select both a folder and things inside it; the web UI
        // drops the nested ones so the backend does not restore a subtree twice.
        const items = params.deNestSelection ? filterNestedItems(inputItems) : inputItems;
        const selectedItemCount = items.length;

        // One job per snapshot (KART's groupItemsBySnapshot): live items share the browse
        // snapshot, each deleted item restores from just before its own deletion.
        const { groups, browsingSnaptime } = await resolveSnapshotGroups(authConfig, params.device, items, params.snaptime);
        source = `${connector.name} (${connector.guid}) snapshot${groups.length > 1 ? 's' : ''} `
            + groups.map(group => group.snapshot.root).join(', ');
        target = params.restoreToFolder ? 'ToFolder' : 'InPlace';

        // Re-deriving paths from the item id stops a selection crossing connectors, but it
        // cannot tell a real path from a plausible invented one — a single edited character
        // used to schedule a job that silently restored nothing. Confirm each group is
        // really in ITS snapshot before writing to the customer's production system.
        for (const group of groups) {
            const missingItems = await findMissingItems(authConfig, params.device, group.items, group.snapshot.tstamp);

            if (missingItems.length) {
                throw new Error(
                    `Refusing to restore — these items are not in the snapshot at ${group.snapshot.tstamp}: `
                    + `${missingItems.map(item => item.id).join(', ')}. `
                    + 'Pass items through verbatim from search_snapshot_data (ids are not editable), '
                    + 'and check that snaptime is one where the items still existed.'
                );
            }
        }

        // Salesforce: a selection made up entirely of SObject records is restored via
        // Rules.RestoreRecords (the webapp's SF multistep restore); every other SF
        // selection goes through the generic path engine with EnvironmentRestoreInfo.
        const isSforce = connector.type === CLOUD_TYPES.SFORCE;
        const isSfRecordsRestore = isSforce
            && items.every(item => normalizeUdt(item.meta.udt) === UDTSF.SFSObjectRecord);
        const sfEnvironmentInfo = isSforce
            ? await resolveSfEnvironmentInfo(authConfig, params.device)
            : undefined;

        // Everything below the path list is identical for every job, so the rules are
        // rebuilt per job from the same params — only RestorePaths/RestoreRecords differ.
        const buildRulesFor = (jobPaths: string[], records?: ISfRestoreRecords): IRestoreRules => {
            const rules = buildRestoreRules(jobPaths, params);

            // Entra ID / Azure DevOps: the webapp's restore dialogs always use DeltaRestore
            // (azure-standard-restore, azure-multiselect-restore, azure-do-*). Only the
            // default changes — an explicit folderRestoreMode still wins.
            if ((connector.type === CLOUD_TYPES.AZURE_AD || connector.type === CLOUD_TYPES.AZURE_DO)
                && !params.folderRestoreMode) {
                rules.Mode.FolderRestoreMode = 'DeltaRestore';
            }

            // Entra ID multistep options — Options.IncludeRelatedItems/OverwriteExistingItems,
            // stringified like the webapp's azure-multistep restoreOptionsConfig. Overwrite is
            // only meaningful when related items are included.
            if (connector.type === CLOUD_TYPES.AZURE_AD
                && (params.azureRestoreRelatedItems !== undefined || params.azureOverwriteExistingItems !== undefined)) {
                const includeRelated = params.azureRestoreRelatedItems ?? false;

                rules.Options = {
                    ...rules.Options,
                    IncludeRelatedItems: String(includeRelated),
                    OverwriteExistingItems: String(includeRelated && (params.azureOverwriteExistingItems ?? false))
                };
            }

            if (sfEnvironmentInfo) {
                rules.EnvironmentRestoreInfo = sfEnvironmentInfo;

                // SF record restore method → related-records flags, exactly as the webapp's
                // scheduleSelectiveItemsRestore maps SFRestoreMethodEnum.
                switch (params.sfRestoreMethod) {
                    case 'records-relink':
                        rules.LinkExistingChildren = 'true';
                        break;
                    case 'records-relink-recreate':
                        rules.LinkExistingChildren = 'true';
                        rules.RestoreRelated = 'true';
                        break;
                    case 'full-restore':
                        rules.RestoreRelated = 'true';
                        break;
                }

                if (params.sfSafeRestore) {
                    rules.DisableAutomations = { AllAutomations: true };
                }
            }

            if (records) {
                delete rules.RestorePaths;
                rules.RestoreRecords = records;
            }

            return rules;
        };

        const comment = params.comment?.trim();
        const restoreMethod = params.restoreToFolder ? 'ToFolder' : 'InPlace';

        // The whole job body apart from the snapshot and `Rules.RestorePaths.Path` is
        // shared across every job — a job only swaps its path list and SnapshotId in.
        const buildJobBody = (jobRules: IRestoreRules, snapshotId: string): ICreateJobBody => ({
            description: `[srestore] ${RESTORE_JOB_ORIGIN} [user] [${connector.type}] {${connector.name}}`,
            type: 'srestore',
            immediate: true,
            priority: 1,
            ...comment ? { comment } : {},
            commands: {
                restore: {
                    RestoreConfig: {
                        SnapshotId: snapshotId,
                        Rules: jobRules
                    }
                }
            }
        });

        const submitJob = async (jobRules: IRestoreRules, snapshotId: string) => {
            const { requestConfig, applyDataCallback } = createJob(
                authConfig.keepitGuid,
                params.device,
                buildJobBody(jobRules, snapshotId)
            );

            return makeRequest(requestConfig, authConfig, applyDataCallback);
        };

        // Snapshot fields stay top-level only while every job reads one snapshot; a
        // multi-snapshot result carries them per job row instead.
        const [singleGroup] = groups;
        const sharedResult = {
            connector,
            ...groups.length === 1
                ? { snapshotId: singleGroup.snapshot.root, snapshotTimestamp: singleGroup.snapshot.tstamp }
                : {},
            restoreMethod,
            itemCount: selectedItemCount
        };

        // Plan every job before scheduling anything: per group — version expansion (browse
        // snaptime, webapp parity), path building against the group's own snapshot, then
        // the size-cap split — so a mid-sequence scheduling failure can report exactly
        // which planned jobs remain. Salesforce record restores carry `RestoreRecords`
        // instead of `RestorePaths`, so they are not path-based — one job per snapshot
        // group, never size-split.
        type TPlannedJob = { snapshot: ISnapshotVersion; paths: string[]; records?: ISfRestoreRecords; };
        const plannedJobs: TPlannedJob[] = [];
        const allPaths: string[] = [];
        let recordObjectCount = 0;

        for (const group of groups) {
            if (isSfRecordsRestore) {
                const records = buildSfRestoreRecords(group.items);

                recordObjectCount += records.SObject.length;
                plannedJobs.push({ snapshot: group.snapshot, paths: [], records });
                continue;
            }

            // A version-mode restore of files first expands each file with its version
            // nodes (and list-item attachments), exactly as the web app's OneDrive/SP file
            // restore does. Folder items pass through untouched.
            const groupItems = params.restoreVersion || params.restoreSPVersions
                ? await expandItemsWithFileVersions(authConfig, params.device, group.items, browsingSnaptime)
                : group.items;

            const paths = params.restoreSPVersions
                ? generateSharePointVersionPaths(params.restoreSPVersions, groupItems)
                : (await Promise.all(groupItems.map(item =>
                    getSingleItemPaths(authConfig, params.device, item, group.snapshot.tstamp)))).flat();

            if (!paths.length) {
                throw new RestoreAuditError(
                    groups.length > 1
                        ? `The items from the ${group.snapshot.tstamp} snapshot expanded to zero restore paths — `
                        + 'nothing was scheduled.'
                        : 'The selection expanded to zero restore paths — nothing was scheduled.',
                    'refused'
                );
            }
            allPaths.push(...paths);

            // Version-expanded selections can multiply into hundreds of paths; a single job
            // body over the size cap has unverified backend behaviour, so split the paths
            // so each job stays under it. Below the cap this is exactly one batch → one
            // job, byte-identical to before. The real envelope is measured (job body with
            // an empty path list) so the per-path estimate can never undercount the body.
            const envelopeBytes = Buffer.byteLength(
                generateXmlBody(buildJobBody(buildRulesFor([]), group.snapshot.root), 'job'),
                'utf8'
            );

            for (const batch of batchPathsForRestore(paths, envelopeBytes)) {
                plannedJobs.push({ snapshot: group.snapshot, paths: batch });
            }
        }

        const createdJobs: {
            jobId: string;
            pathCount: number;
            snapshotId: string;
            snapshotTimestamp: string;
        }[] = [];

        for (const [index, planned] of plannedJobs.entries()) {
            try {
                const createdJob = await submitJob(
                    buildRulesFor(planned.paths, planned.records),
                    planned.snapshot.root
                );

                createdJobs.push({
                    jobId: createdJob.jobId,
                    pathCount: planned.paths.length,
                    snapshotId: planned.snapshot.root,
                    snapshotTimestamp: planned.snapshot.tstamp
                });
            } catch (error) {
                // A lone job failing needs no split bookkeeping — rethrow untouched.
                if (plannedJobs.length === 1) {
                    throw error;
                }

                // Do not swallow jobs already scheduled — report which ids were created so
                // the caller can track them and only retry the remaining items.
                const detail = error instanceof Error ? error.message : String(error);
                const alreadyCreated = createdJobs.map(job => job.jobId);

                throw new Error(
                    `The selection was split into ${plannedJobs.length} restore jobs and job ${index + 1} `
                    + `failed to schedule on "${connector.name}": ${detail}. `
                    + (alreadyCreated.length
                        ? `${alreadyCreated.length} job(s) were already created and are running (covering only part `
                        + `of the selection): ${alreadyCreated.join(', ')}. Check them with get_active_jobs before retrying the rest.`
                        : 'No jobs were created.')
                );
            }
        }

        const trackingNote =
            'Track progress with get_active_jobs. Once each job finishes, call check_restore_outcome with its '
            + 'jobId to confirm what was actually restored — a "failed" job may still have restored most items, '
            + 'and a job that restored nothing must not be reported as a success.';

        // A single job → the original result shape (jobId at the top level) so existing
        // consumers are unaffected.
        if (createdJobs.length === 1) {
            const [onlyJob] = createdJobs;
            const result: IRestoreSnapshotItemsResult = { jobId: onlyJob.jobId, ...sharedResult, paths: allPaths };

            logRestoreAudit({
                action,
                user,
                source,
                target,
                outcome: 'submitted',
                detail: isSfRecordsRestore
                    ? `jobId ${onlyJob.jobId}; ${selectedItemCount} record(s) across ${recordObjectCount} object(s)`
                    : `jobId ${onlyJob.jobId}; ${selectedItemCount} item(s); ${allPaths.length} path(s)`
            });

            return {
                result,
                success: true,
                messages: [
                    isSfRecordsRestore
                        ? `Scheduled Salesforce record restore job ${onlyJob.jobId} on "${connector.name}" for `
                        + `${selectedItemCount} record(s) across ${recordObjectCount} object(s) `
                        + `from the ${onlyJob.snapshotTimestamp} snapshot.`
                        : `Scheduled restore job ${onlyJob.jobId} on "${connector.name}" for ${allPaths.length} path(s) `
                        + `from the ${onlyJob.snapshotTimestamp} snapshot.`,
                    trackingNote
                ]
            };
        }

        // Several jobs — one per snapshot group, large groups further split by the size
        // cap → every job in a `jobs` array, each row carrying its own snapshot.
        const result: IRestoreSnapshotItemsResult = {
            jobs: createdJobs,
            jobCount: createdJobs.length,
            ...sharedResult,
            paths: allPaths
        };

        const jobIds = createdJobs.map(job => job.jobId);
        const splitReasons = [
            ...groups.length > 1
                ? [`the items were last seen in ${groups.length} different snapshots (one job per snapshot)`]
                : [],
            ...createdJobs.length > groups.length
                ? ['large path lists were split to keep each job within backend size limits']
                : []
        ];

        logRestoreAudit({
            action,
            user,
            source,
            target,
            outcome: 'submitted',
            detail: `jobIds ${jobIds.join(', ')}; ${selectedItemCount} item(s); ${allPaths.length} path(s) `
                + `across ${createdJobs.length} jobs / ${groups.length} snapshot(s)`
        });

        return {
            result,
            success: true,
            messages: [
                `Scheduled ${createdJobs.length} restore jobs on "${connector.name}" — ${splitReasons.join('; ')}:`,
                ...createdJobs.map(job =>
                    `- ${job.jobId}: ${isSfRecordsRestore ? 'records' : `${job.pathCount} path(s)`} `
                    + `from the ${job.snapshotTimestamp} snapshot`),
                trackingNote
            ]
        };
    } catch (error) {
        // One audit line per attempt: the tagged refusals/not-found conditions keep their
        // outcome, everything else is a failure. Replaces the old free-form logger.error.
        logRestoreAudit({
            action,
            user,
            source,
            target,
            outcome: restoreAuditOutcomeOf(error),
            detail: (error as Error).message
        });
        throw error;
    }
};
