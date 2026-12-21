/**
 * OneDrive / SharePoint file-version expansion for restore.
 *
 * Ported 1:1 from KeepitWebApp: `getFileMsSnapshots` (`app/src/helpers/versions.helper.ts`)
 * and `getAllOneDriveFilesToRestore`
 * (`app/src/components/restore/connectors/o365/helpers/o365-restore-onedrive.helper.ts`).
 *
 * When a file is restored with a version mode (`restoreVersion` / `restoreSPVersions`),
 * the web app first expands the selection with every version node of that file (system
 * bsearch items carrying `version_id`), plus list-item attachments for SharePoint list
 * items — and only then builds restore paths over the expanded list. Folders never
 * expand; their version modes are handled by the job rules alone.
 */
import { getBSearch } from '../../api/bsearch-api.js';
import { getFullyEncodedURI } from '../../helpers/url.helper.js';
import { makeRequest } from '../../helpers/make-request.helper.js';
import { UDTO365 } from '../../udt/index.js';
import { getItemPath, isFolderItem, normalizeUdt } from './restore-paths.helper.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import type { IRestoreItemInput } from './restore.interfaces.js';

interface IFileVersionsFilterParams {
    deleted?: boolean;
    versionId?: boolean;
    uniqKey: 'list_item_id' | 'unique_id';
    uniqValue: string;
    udt?: string;
}

/**
 * All version/attachment nodes of one file. Webapp: `getFileMsSnapshots` — a bsearch
 * over system items filtered by the file's `unique_id` / `list_item_id`, paginated
 * until `totalResults` is exhausted, sorted by `version_id` descending.
 */
const getFileVersionNodes = async (
    authConfig: IAuthConfig,
    deviceId: string,
    item: IRestoreItemInput,
    snaptime: string,
    filterParams: IFileVersionsFilterParams
): Promise<IRestoreItemInput[]> => {
    // The filter string is built exactly as the webapp does, trailing comma included.
    const filterString = `${filterParams.deleted ? 'deleted' : '!deleted'},sys,`
        + `${filterParams.versionId ? 'version_id,' : ''}`
        + `${filterParams.uniqKey}=${filterParams.uniqValue},`
        + `${filterParams.udt ? 'udt=' + filterParams.udt : ''}`;

    const baseParams = {
        device: deviceId,
        pathRoot: getFullyEncodedURI(getItemPath(item.id).replace(/\/+/g, '/')),
        noFolder: true,
        snaptime
    };
    const filteringObject = {
        filterType: 'filterAnd' as const,
        AND: [filterString],
        OR: []
    };

    const collected: IRestoreItemInput[] = [];
    let startIndex = 0;
    let totalResults = Infinity;
    let itemsPerPage = 100;

    while (startIndex < totalResults) {
        const { requestConfig, applyDataCallback } = getBSearch(
            authConfig.keepitGuid,
            startIndex === 0
                ? baseParams
                : { ...baseParams, startIndex, count: itemsPerPage },
            filteringObject
        );

        const response = await makeRequest(requestConfig, authConfig, applyDataCallback);

        totalResults = +response.results.totalResults || 0;
        itemsPerPage = +response.results.itemsPerPage || 100;
        collected.push(...response.results.entry as unknown as IRestoreItemInput[]);
        startIndex += itemsPerPage;
    }

    return collected.sort((first, second) => {
        const firstVersionId = +(first.meta?.version_id || 0);
        const secondVersionId = +(second.meta?.version_id || 0);

        return firstVersionId > secondVersionId ? -1 : 1;
    });
};

/**
 * Expands file items with their version nodes (and list-item attachments) ahead of a
 * version-mode restore. Webapp: `getAllOneDriveFilesToRestore` — the expansion the
 * OneDrive/SharePoint file-restore modals run before calling `restore()`.
 *
 * `snaptime` here is the *browsing* snapshot time (the selected snaptime, or the
 * connector's latest), not the resolved restore snapshot — matching the web app.
 */
export const expandItemsWithFileVersions = async (
    authConfig: IAuthConfig,
    deviceId: string,
    items: IRestoreItemInput[],
    snaptime: string
): Promise<IRestoreItemInput[]> => {
    const expandedItems = [...items];

    for (const item of items) {
        if (isFolderItem(item)) {
            continue;
        }

        const udt = normalizeUdt(item.meta.udt);
        const isSharePointFile = udt === UDTO365.MSGDocLibFile || udt === UDTO365.RESTListItem;
        const uniqKey = isSharePointFile ? 'list_item_id' : 'unique_id';
        const uniqValue = item.meta[uniqKey];

        if (typeof uniqValue !== 'string' || !uniqValue) {
            throw new Error(
                `Item ${item.id} has no "${uniqKey}" in its meta — pass the item exactly as `
                + 'returned by search_snapshot_data, or restore it without a version mode.'
            );
        }

        const versionNodes = await getFileVersionNodes(authConfig, deviceId, item, snaptime, {
            deleted: item.deleted,
            versionId: true,
            uniqKey,
            uniqValue
        });
        expandedItems.push(...versionNodes);

        // SharePoint list items additionally carry attachment nodes.
        if (udt === UDTO365.RESTListItem) {
            const attachmentNodes = await getFileVersionNodes(authConfig, deviceId, item, snaptime, {
                deleted: item.deleted,
                uniqKey,
                uniqValue,
                udt: `${UDTO365.MSGListItemAttachment}`
            });
            expandedItems.push(...attachmentNodes);
        }
    }

    return expandedItems;
};
