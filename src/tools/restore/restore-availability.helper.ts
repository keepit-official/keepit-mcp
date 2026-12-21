/**
 * Which browsed items may be restored, and whether a restore is already running for them.
 *
 * Ported from KeepitWebApp:
 *  - `checkItemRestoreAvailability` / `isSalesForceItemDisabledForRestore` /
 *    `checkMultiselectRestoreDisability` / `checkItemRestorePossibility`
 *    (`app/src/components/restore/browsing-restore.helper.ts`)
 *  - the two extra filters applied at the call sites: `!item.deleted`
 *    (`checkItemsRestorePossibilityCount`) and `!checkIfAzureRestoreAllowed(udt)`
 *    (`browsing.helper.ts` / `browsing-actions-wrapper.tsx`).
 */
import { getFilteredJobs, getJob } from '../../api/jobs-api.js';
import { getBSearch } from '../../api/bsearch-api.js';
import { makeRequest, MakeRequestErrorException } from '../../helpers/make-request.helper.js';
import { unMaskNodeName } from '../../helpers/encode.helper.js';
import { getFullyEncodedURI } from '../../helpers/url.helper.js';
import {
    getUdtEnumValues,
    isUdtInRange,
    isUdtOneOf,
    UDTDSLBambooHR,
    UDTDSLConfluence,
    UDTDSLDocusign,
    UDTDSLForma,
    UDTDSLGithub,
    UDTDSLJira,
    UDTDSLMiro,
    UDTDSLMonday,
    UDTDSLOkta,
    UDTPBI,
    UDTSF
} from '../../udt/index.js';
import { createStandardPath, getItemPath, isFolderItem, normalizeUdt } from './restore-paths.helper.js';
import {
    AZURE_DISABLED_RESTORE_UDTS,
    AZURE_DO_DISABLED_RESTORE_UDTS,
    AZURE_MULTISTEP_ONLY_UDTS,
    CLOUD_TYPES,
    D365_INSTANCE_UDTS,
    DSL_CLOUD_TYPES,
    MULTISELECT_EXCLUSIVE_UDTS,
    O365_RESTORE_DISABLED_UDTS,
    SF_RESTORE_DISABLED_UDTS,
    ZENDESK_DISABLED_RESTORE_UDTS
} from './restore.constants.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import type {
    IRestorabilityVerdict,
    IRestoreItemInput,
    IRestoreJobSummary
} from './restore.interfaces.js';

/** How many active restore jobs are inspected per round trip — the webapp's batch size. */
const ACTIVE_JOB_BATCH_SIZE = 5;

/** Existence probes run in the same small batches as the active-job detail fetches. */
const EXISTENCE_BATCH_SIZE = 5;

/** `bsearch` reports an entirely absent parent path this way instead of returning nothing. */
const MISSING_PATH_EXPLANATION = /Specified path does not exist/i;

const DSL_DISABLED_UDT_ENUMS: Record<string, Record<string, number | string>> = {
    [CLOUD_TYPES.CONFLUENCE]: UDTDSLConfluence,
    [CLOUD_TYPES.DOCUSIGN]: UDTDSLDocusign,
    [CLOUD_TYPES.JIRA]: UDTDSLJira,
    [CLOUD_TYPES.OKTA]: UDTDSLOkta,
    [CLOUD_TYPES.MIRO]: UDTDSLMiro,
    [CLOUD_TYPES.BAMBOOHR]: UDTDSLBambooHR,
    [CLOUD_TYPES.MONDAY]: UDTDSLMonday,
    [CLOUD_TYPES.GITHUB]: UDTDSLGithub,
    [CLOUD_TYPES.AUTODESK]: UDTDSLForma
};

const isSalesForceItemDisabledForRestore = (item: IRestoreItemInput): boolean => {
    const udt = normalizeUdt(item.meta.udt);

    const isSfReadOnly = Object.hasOwn(item.meta, 'sf-standard')
        && Object.hasOwn(item.meta, 'sf-createable');
    const hasSfReadOnly = Object.hasOwn(item.meta, 'sf-readonly');

    const isSfMetadata = udt === UDTSF.SFMetadata;
    const isSfRecordReadOnly = !isFolderItem(item) && !isSfMetadata && hasSfReadOnly;
    const isSfMetadataReadOnly = isSfMetadata && hasSfReadOnly;

    return isUdtOneOf(udt, SF_RESTORE_DISABLED_UDTS)
        || isSfReadOnly
        || isSfRecordReadOnly
        || isSfMetadataReadOnly;
};

/** Direct port of the webapp's per-connector UDT dispatch. */
export const checkItemRestoreAvailability = (
    connectorType: string,
    item: IRestoreItemInput
): boolean => {
    const udt = normalizeUdt(item.meta.udt);

    if (connectorType === CLOUD_TYPES.DYNAMICS365) {
        return isUdtOneOf(udt, D365_INSTANCE_UDTS);
    }
    if (connectorType === CLOUD_TYPES.SFORCE) {
        return !isSalesForceItemDisabledForRestore(item);
    }
    if (connectorType === CLOUD_TYPES.POWER_BI) {
        return udt !== UDTPBI.PBIWorkspacesFolder;
    }
    if (connectorType === CLOUD_TYPES.AZURE_AD) {
        return !isUdtOneOf(udt, AZURE_DISABLED_RESTORE_UDTS);
    }
    if (connectorType === CLOUD_TYPES.ZENDESK) {
        return !isUdtOneOf(udt, ZENDESK_DISABLED_RESTORE_UDTS);
    }
    if (connectorType === CLOUD_TYPES.AZURE_DO) {
        return !isUdtOneOf(udt, AZURE_DO_DISABLED_RESTORE_UDTS);
    }
    if (DSL_CLOUD_TYPES.includes(connectorType)) {
        const disabledEnum = DSL_DISABLED_UDT_ENUMS[connectorType];

        return disabledEnum
            ? !isUdtOneOf(udt, getUdtEnumValues(disabledEnum))
            : !!udt;
    }

    return !!udt
        && !isUdtOneOf(udt, O365_RESTORE_DISABLED_UDTS)
        && !isUdtInRange(udt, 'SF');
};

/**
 * The full per-item verdict, including the two filters the web UI applies outside
 * `checkItemRestoreAvailability`.
 *
 * The deleted-item rule is asymmetric in the web UI and reproduced as such: the
 * single-item row action allows restoring a deleted item (it resolves the snapshot
 * backwards from `updated`), while the multi-select toolbar excludes deleted items
 * from its restorable count — see `checkItemsRestorePossibilityCount`.
 */
export const getItemRestorability = (
    connectorType: string,
    item: IRestoreItemInput
): IRestorabilityVerdict => {
    // The webapp's deleted-in-multiselect blocker is deliberately NOT ported (any more):
    // it guarded the single-snapshot-per-call limitation, and `restoreSnapshotItems` now
    // groups a selection into one job per snapshot, restoring each deleted item from just
    // before its own deletion.
    if (!checkItemRestoreAvailability(connectorType, item)) {
        return {
            id: item.id,
            restorable: false,
            reason: `Item type (udt ${normalizeUdt(item.meta.udt)}) is not restorable on a "${connectorType}" connector.`
        };
    }

    if (isUdtOneOf(normalizeUdt(item.meta.udt), AZURE_MULTISTEP_ONLY_UDTS)) {
        return {
            id: item.id,
            restorable: false,
            reason: 'This Entra ID item is restored through the multistep Azure restore wizard, which is not exposed over MCP.'
        };
    }

    return { id: item.id, restorable: true };
};

/**
 * A selection mixing the Global Term Store with anything else is refused outright.
 * Returns the blocking reason, or `undefined` when the selection is fine.
 */
export const getMultiselectBlocker = (items: IRestoreItemInput[]): string | undefined =>
    items.length > 1
        && items.some(item => isUdtOneOf(normalizeUdt(item.meta.udt), MULTISELECT_EXCLUSIVE_UDTS))
        ? 'The Global Term Store can only be restored on its own, not together with other items.'
        : undefined;

const getRestoreJobPaths = (job: IRestoreJobSummary | undefined): string[] => {
    const rules = job?.commands?.restore?.RestoreConfig?.Rules;

    if (!rules) {
        return [];
    }

    if (rules.RestorePaths?.Path) {
        return Array.isArray(rules.RestorePaths.Path)
            ? rules.RestorePaths.Path
            : [rules.RestorePaths.Path];
    }

    // Site-shaped restores (SharePoint wizards) record their scope as URLs instead.
    const siteUrl = rules.RestoreSites?.Site?.URL;
    if (siteUrl) {
        return Array.isArray(siteUrl) ? siteUrl : [siteUrl];
    }

    if (rules.RestoreSharePoint) {
        let site = rules.RestoreSharePoint.Site;
        while (site?.SubSites) {
            site = site.SubSites.Site;
        }

        return site?.UrlToRelocate ? [site.UrlToRelocate] : [];
    }

    return [];
};

/**
 * Is this item actually present in the snapshot being restored from?
 *
 * Everything is derived from `item.id` and never from the caller-supplied `name`, so a
 * selection whose path was edited or invented cannot smuggle itself through by editing
 * `name` to match. Three backend quirks are load-bearing here, all verified against
 * ws-test-b:
 *  - `bsearch` matches `itemName` against the **unmasked** node name, while id segments
 *    store it masked (`-` doubled). Probing with the raw leaf misses every real item
 *    whose name contains a dash — which is most of Drive and every GUID-named M365 node.
 *  - an empty `pathRoot` is rejected outright ("Path root doesn't start with a slash"),
 *    so a root-level item has to ask for '/'.
 *  - a parent path that does not exist at all raises an HttpError rather than returning
 *    an empty feed.
 *  - `getBSearch` concatenates params verbatim, so both values must be URI-encoded here —
 *    a raw `+` (EWS email ids are full of them) reaches the server as a space and makes
 *    every such item look missing.
 */
const itemExistsInSnapshot = async (
    authConfig: IAuthConfig,
    deviceId: string,
    item: IRestoreItemInput,
    snaptime: string
): Promise<boolean> => {
    const itemName = unMaskNodeName(item.id.split('/').pop() ?? '');

    if (!itemName) {
        return false;
    }

    const { requestConfig, applyDataCallback } = getBSearch(
        authConfig.keepitGuid,
        {
            device: deviceId,
            snaptime,
            pathRoot: getFullyEncodedURI(getItemPath(item.id) || '/'),
            itemName: getFullyEncodedURI(itemName),
            count: 1,
            recursive: 0
        },
        { filterType: 'filterAnd', AND: [...item.deleted ? [] : ['!deleted'], '!sys'] }
    );

    try {
        const { results } = await makeRequest(requestConfig, authConfig, applyDataCallback);

        return results.entry.length > 0;
    } catch (error) {
        if (error instanceof MakeRequestErrorException && MISSING_PATH_EXPLANATION.test(error.message)) {
            return false;
        }

        throw error;
    }
};

/**
 * The subset of `items` that no longer exists in the snapshot at `snaptime`.
 *
 * The MCP re-derives every restore path from the item id rather than trusting the
 * caller, which stops a selection from crossing connectors but cannot tell a real path
 * from a plausible-looking invented one — so a mangled id used to schedule a job that
 * silently restored nothing, or worse, a different real item. Probing costs one request
 * per item; restores are deliberate and rare, and a job that writes to production is
 * worth confirming first.
 */
export const findMissingItems = async (
    authConfig: IAuthConfig,
    deviceId: string,
    items: IRestoreItemInput[],
    snaptime: string
): Promise<IRestoreItemInput[]> => {
    const missing: IRestoreItemInput[] = [];

    for (let offset = 0; offset < items.length; offset += EXISTENCE_BATCH_SIZE) {
        const batch = items.slice(offset, offset + EXISTENCE_BATCH_SIZE);

        const present = await Promise.all(
            batch.map(item => itemExistsInSnapshot(authConfig, deviceId, item, snaptime))
        );

        batch.forEach((item, index) => {
            if (!present[index]) {
                missing.push(item);
            }
        });
    }

    return missing;
};

/**
 * Finds a currently-running `srestore` job that already covers one of these items.
 * Mirrors `checkItemRestorePossibility` — a year either side of now, active jobs only,
 * details fetched in batches of five.
 */
export const findRunningRestoreJob = async (
    authConfig: IAuthConfig,
    deviceId: string,
    items: IRestoreItemInput[],
    now: Date
): Promise<IRestoreJobSummary | undefined> => {
    const fromTime = new Date(now);
    fromTime.setFullYear(fromTime.getFullYear() - 1);
    const toTime = new Date(now);
    toTime.setFullYear(toTime.getFullYear() + 1);

    const { requestConfig, applyDataCallback } = getFilteredJobs(authConfig.keepitGuid, deviceId, {
        'from-time': fromTime.toISOString(),
        'to-time': toTime.toISOString(),
        'active-only': 'true'
    });

    const activeJobs = await makeRequest(requestConfig, authConfig, applyDataCallback);
    // `IJob['type']` is declared as an array but arrives as a scalar from the XML parser,
    // so compare stringified rather than with `===`.
    const activeRestoreJobs = activeJobs.filter(job => String(job.type) === 'srestore');

    if (!activeRestoreJobs.length) {
        return undefined;
    }

    const wantedPaths = new Set(items.map(createStandardPath));

    for (let offset = 0; offset < activeRestoreJobs.length; offset += ACTIVE_JOB_BATCH_SIZE) {
        const batch = activeRestoreJobs.slice(offset, offset + ACTIVE_JOB_BATCH_SIZE);

        const details = await Promise.all(batch.map(job => {
            const jobRequest = getJob(authConfig.keepitGuid, deviceId, job.guid);

            return makeRequest(jobRequest.requestConfig, authConfig, jobRequest.applyDataCallback);
        }));

        const match = details.find(({ job }) =>
            getRestoreJobPaths(job).some(path => wantedPaths.has(path)));

        if (match) {
            return match.job;
        }
    }

    return undefined;
};
