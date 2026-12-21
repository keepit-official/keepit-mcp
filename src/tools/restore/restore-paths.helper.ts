/**
 * Container-path construction for a selective (`srestore`) restore.
 *
 * Ported 1:1 from KeepitWebApp `app/src/components/restore/browsing-restore.helper.ts`
 * (`createContainerPaths`, `getSingleItemPaths`, `getFilteredRestorePaths` and the two
 * attachment-filter builders). The backend matches these strings literally — any
 * deviation restores the wrong node or nothing at all, so resist "cleaning it up".
 */
import { getBSearch } from '../../api/bsearch-api.js';
import { getFullyEncodedURI } from '../../helpers/url.helper.js';
import { makeRequest } from '../../helpers/make-request.helper.js';
import { maskNodeName } from '../../helpers/encode.helper.js';
import { UDTO365 } from '../../udt/index.js';
import { ITEM_ID_GUID_OFFSET, ITEM_ID_PATH_OFFSET } from './restore.constants.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import type { IFilteringParams } from '../../api/api-types/bsearch-api.js';
import type { IRestoreItemInput } from './restore.interfaces.js';

/** `<6 chars><20-char connector guid><path>` — see `getDeviceIdFromItemId` in the webapp. */
export const getConnectorGuidFromItemId = (itemId: string) =>
    itemId.slice(ITEM_ID_GUID_OFFSET, ITEM_ID_PATH_OFFSET);

/**
 * The item's *parent* path, re-derived from its id rather than trusted from the caller.
 * Equivalent to the webapp's `normalizeBsearchItem` → `item.path`.
 */
export const getItemPath = (itemId: string) =>
    itemId.slice(ITEM_ID_PATH_OFFSET).split('/').slice(0, -1).join('/');

export const isFolderItem = (item: IRestoreItemInput) => item.content?._type === 'folder';

/**
 * The path leaf for an item — always the last segment of its id.
 *
 * The webapp's `createContainerPaths` *appears* to use `maskNodeName(item.name)` for
 * folders, but that branch tests `item.isFolder`, which the browsing page's normalizer
 * never sets (only the shares app and two legacy pages assign it) — so for every item
 * that actually reaches `restore()` the file branch runs and the leaf is the id's last
 * segment. Since id segments store node names in masked form, the two coincide whenever
 * `name` is the true display name; deriving from the id is both what the webapp executes
 * and immune to a caller-supplied `name` drifting from the snapshot.
 */
const getItemLeaf = (item: IRestoreItemInput) => item.id.split('/').pop();

/**
 * The webapp keeps `udt` numeric via its own `parseBsearchMeta`; the MCP's version
 * leaves every meta value as a string. Normalise here so the UDT lists actually match.
 */
export const normalizeUdt = (udt: number | string | undefined): number => {
    const parsed = Number(udt);

    return Number.isFinite(parsed) ? parsed : 0;
};

export const createContainerPaths = (
    item: IRestoreItemInput,
    additionalAttachments?: string[]
): string[] => {
    const paths: string[] = [];
    const itemPath = getItemPath(item.id).substring(1);

    if (additionalAttachments?.length) {
        additionalAttachments.forEach(attachment => {
            paths.push('/' + itemPath + '/' + attachment);
        });
    } else {
        paths.push('/' + (itemPath && itemPath + '/') + getItemLeaf(item));
    }

    if (item.meta.logical_item_parts) {
        item.meta.logical_item_parts
            .split(':')
            .forEach(part => part && paths.push(part));
    }

    return paths;
};

/**
 * The path used to compare against paths of already-running restore jobs and for
 * de-nesting. Webapp: `createStandardPath` — which masks `item.name` for folders, but
 * job paths are built from id segments (see `getItemLeaf`), so comparing id-derived
 * paths on both sides keeps the check self-consistent.
 */
export const createStandardPath = (item: IRestoreItemInput) => {
    const itemPath = getItemPath(item.id).substring(1);

    return '/' + (itemPath && itemPath + '/') + getItemLeaf(item);
};

const getSharePointAttachmentsFilter = (item: IRestoreItemInput): IFilteringParams => {
    const meta = item.meta;
    const udt = normalizeUdt(meta.udt);
    const logicalItemId = meta.logical_item_id;
    const listItemId = meta.list_item_id;
    const versionId = meta.version_id;
    const ngDriveItemId = meta.ng_drive_item_id;

    const sharePointFilterUdtMap: Record<number, string> = {
        313320: '313321', // DocumentLib File -> DocumentLib File fields
        313322: '313323', // DocumentLib File version -> DocumentLib File version fields
        314710: '312132', // ListItem -> Attachments
        314720: '312132' // ListItemVersion -> Attachments
    };

    const filteringObject: IFilteringParams = {
        filterType: 'filterAnd',
        AND: [`!deleted,logical_item_id=${logicalItemId}`],
        OR: []
    };

    if (!udt) {
        return filteringObject;
    }

    const filteredUdt = sharePointFilterUdtMap[udt];
    const isSystemItem = Object.hasOwn(meta, 'sys');

    if (!filteredUdt) {
        return filteringObject;
    }

    if (listItemId && versionId && !ngDriveItemId) {
        filteringObject.AND = [`!deleted,${isSystemItem ? 'sys' : ''}list_item_id=${listItemId}`];
        filteringObject.OR = [`version_id=${versionId},${!isSystemItem ? `udt=${filteredUdt}` : ''}`];
    } else if (ngDriveItemId && versionId) {
        filteringObject.AND = [`!deleted,ng_drive_item_id=${ngDriveItemId},version_id=${versionId}`];
        filteringObject.OR = [`udt=${udt},udt=${filteredUdt}`];
    } else if (listItemId) {
        filteringObject.AND = [`!deleted,list_item_id=${listItemId}`];
        filteringObject.OR = [`udt=${udt},udt=${filteredUdt}`];
    }

    return filteringObject;
};

const getCalendarAttachmentsFilter = (item: IRestoreItemInput): IFilteringParams => ({
    filterType: 'filterAnd',
    AND: [`!deleted,udt=100150,item_id=${encodeURIComponent(item.name.replaceAll('-', '/'))}`],
    OR: []
});

const getItemAdditionalAttachments = async (
    authConfig: IAuthConfig,
    deviceId: string,
    item: IRestoreItemInput,
    snapshotTstamp: string,
    filteringObject: IFilteringParams
): Promise<string[]> => {
    const { requestConfig, applyDataCallback } = getBSearch(
        authConfig.keepitGuid,
        {
            device: deviceId,
            // `getBSearch` concatenates params verbatim; the webapp encodes pathRoot itself.
            // (The webapp also passes a redundant `userId` query param — the account is
            // already in the path, and the MCP's other bsearch calls omit it.)
            pathRoot: getFullyEncodedURI(getItemPath(item.id)),
            snaptime: snapshotTstamp
        },
        filteringObject
    );

    const response = await makeRequest(requestConfig, authConfig, applyDataCallback);

    // Attachment nodes are addressed by the last segment of their id.
    return response.results.entry.reduce<string[]>((acc, entry) => {
        const itemName = entry.id.split('/').pop();
        if (itemName) {
            acc.push(itemName);
        }

        return acc;
    }, []);
};

/**
 * Every container path a single selected item expands to.
 * Branch order is significant — it is the webapp's `getSingleItemPaths`.
 */
export const getSingleItemPaths = async (
    authConfig: IAuthConfig,
    deviceId: string,
    item: IRestoreItemInput,
    snapshotTstamp: string
): Promise<string[]> => {
    const udt = normalizeUdt(item.meta.udt);

    /* SharePoint 'Lists items' / 'DocLibs files' additional attachments (KNOS-15703). */
    if (item.meta.logical_item_id) {
        const attachments = await getItemAdditionalAttachments(
            authConfig,
            deviceId,
            item,
            snapshotTstamp,
            getSharePointAttachmentsFilter(item)
        );

        return createContainerPaths(item, attachments);
    }

    if (udt === UDTO365.EWSCalendarItem && Object.hasOwn(item.meta, 'ng_item_has_attachments')) {
        const attachments = await getItemAdditionalAttachments(
            authConfig,
            deviceId,
            item,
            snapshotTstamp,
            getCalendarAttachmentsFilter(item)
        );

        return attachments.length
            ? [...createContainerPaths(item), ...createContainerPaths(item, attachments)]
            : createContainerPaths(item);
    }

    if (item.meta.exto) {
        // NOTE: unlike every sibling branch this one uses the raw parent path, with no
        // leading-slash strip. Reproduced as-is from the webapp — do not "fix" without
        // confirming with the backend.
        const maskedName = maskNodeName(item.name);
        const itemPath = getItemPath(item.id);

        return [
            `${itemPath}/[EXT]${maskedName}`,
            `${itemPath}/${maskedName}`
        ];
    }

    if (item.meta.aexto) { // Planner items
        return createContainerPaths(item, [item.meta.aexto, item.name]);
    }

    return createContainerPaths(item);
};

/**
 * Drops any selected item that already lives under another selected item, so the
 * backend does not restore the same subtree twice. Webapp: `getFilteredRestorePaths`.
 *
 * Operates on a local copy — the webapp equivalent mutates its input.
 */
export const filterNestedItems = (items: IRestoreItemInput[]): IRestoreItemInput[] => {
    const withPaths = items.map(item => ({ item, restorePath: createStandardPath(item) }));

    return withPaths
        .sort((first, second) => first.restorePath.length - second.restorePath.length)
        .filter(candidate => !withPaths.some(possibleParent =>
            possibleParent.item.id !== candidate.item.id
            && candidate.restorePath.includes(possibleParent.restorePath)))
        .map(({ item }) => item);
};
