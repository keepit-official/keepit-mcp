import type { z } from 'zod';
import type {
    DownloadItemRequestSchema,
    DownloadPstRequestSchema,
    DownloadZipRequestSchema
} from '../../utils/schemas/requests/download.schemas.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import { headPstProbe, postZipDownload, requestPstGeneration } from '../../api/download-api.js';
import { makeRequest } from '../../helpers/make-request.helper.js';
import { maskNodeName, unMaskNodeName } from '../../helpers/encode.helper.js';
import { getFullyEncodedURI } from '../../helpers/url.helper.js';
import { getItemPath } from '../restore/restore-paths.helper.js';
import { fetchLatestSnaptime, resolveConnector } from '../restore/restore-tools.helper.js';
import type { IPostZipDownloadBody } from '../../api/api-types/download-api.js';
import type { IRestoreItemInput } from '../restore/restore.interfaces.js';
import { logger } from '../../logger/logger.js';

type DownloadItemRequest = z.infer<typeof DownloadItemRequestSchema>;
type IDownloadZipRequest = z.infer<typeof DownloadZipRequestSchema>;
type DownloadPstRequest = z.infer<typeof DownloadPstRequestSchema>;


const getDownloadUrl = (env: string, pathname: string) => {
    const keepitUrl = 'https://' + env + '.keepit.com/';
    const downloadUrl = new URL(`${pathname}?cd`, keepitUrl);

    return downloadUrl.href;
};

export const getDownloadItemUrl = (authConfig: IAuthConfig, params: DownloadItemRequest) => {
    const downloadUrl = getDownloadUrl(authConfig.keepitEnv, params.url);

    return {
        result: { downloadUrl },
        success: true,
        messages: []
    };
};

/**
 * PST export of an Exchange mailbox folder. Ported from the webapp's `downloadAsPst`
 * flow (`use-download-as-pst.hook.ts` + `download.helper.ts`):
 *   1. `HEAD {url}:pst` — `x-tcache: exists` means the PST is ready → return the link.
 *   2. Otherwise `GET {url}:pst` with the `x-object-*` headers, which queues a
 *      server-side `pstrestore` job; call the tool again later for the link.
 *
 * Divergence from the webapp: the human-readable PST name segment is derived from the
 * item's own path (`unMaskNodeName` of the segment after `Users`) instead of the
 * bsearch `resolve/path` round-trip — it only affects the display filename.
 */
export const getDownloadPstUrl = async (authConfig: IAuthConfig, params: DownloadPstRequest) => {
    try {
        const item = params.item as IRestoreItemInput;
        // UDT eligibility and the /download/ url are validated by DownloadPstRequestSchema.
        const itemUrl = item.content?._url as string;

        const probe = headPstProbe(itemUrl);
        const tcache = await makeRequest(probe.requestConfig, authConfig, probe.applyDataCallback);

        if (tcache === 'exists') {
            const result: { ready: boolean; downloadUrl?: string; } = {
                ready: true,
                downloadUrl: getDownloadUrl(authConfig.keepitEnv, `${itemUrl}:pst`)
            };

            return {
                result,
                success: true,
                messages: ['The PST file is ready — use downloadUrl to fetch it.']
            };
        }

        const connector = await resolveConnector(authConfig, params.device);
        const browseSnaptime = params.snaptime ?? await fetchLatestSnaptime(authConfig, params.device);

        if (!browseSnaptime) {
            throw new Error(`Could not determine a snapshot for connector ${params.device}. Pass an explicit snaptime.`);
        }

        const parentPath = getItemPath(item.id);
        const pathSegments = parentPath.split('/');
        const ownerSegment = pathSegments[pathSegments.indexOf('Users') + 1];
        const readableOwner = ownerSegment ? unMaskNodeName(ownerSegment) : item.name;

        const objectPath = [
            getFullyEncodedURI(connector.name),
            getFullyEncodedURI(browseSnaptime),
            getFullyEncodedURI(parentPath.slice(1)),
            getFullyEncodedURI(maskNodeName(item.name))
        ].join('/');

        const generate = requestPstGeneration(itemUrl, {
            'x-object-device': params.device,
            'x-object-path': objectPath,
            'x-alternative-name': getFullyEncodedURI(`${readableOwner} - ${item.name}`)
        });
        await makeRequest(generate.requestConfig, authConfig, generate.applyDataCallback);

        const result: { ready: boolean; downloadUrl?: string; } = { ready: false };

        return {
            result,
            success: true,
            messages: [
                'PST generation was started (a pstrestore job is now preparing the file). '
                + 'Call this tool again in a few minutes — when the file is ready it returns the download URL. '
                + 'Keepit also emails a download link when generation finishes.'
            ]
        };
    } catch (error) {
        logger.error(`[DOWNLOAD_PST] Error preparing PST download: ${JSON.stringify(error)}`);
        throw error;
    }
};

export const getDownloadZipUrl = async (authConfig: IAuthConfig, params: IDownloadZipRequest) => {
    try {
        const { deviceId, ...snapshotBody } = params;

        const body: IPostZipDownloadBody = {
            type: 'zip',
            snapshot: { ...snapshotBody }
        };

        const {
            requestConfig,
            applyDataCallback
        } = postZipDownload(authConfig.keepitGuid, deviceId, body);

        const result = await makeRequest(requestConfig, authConfig, applyDataCallback);

        const downloadUrl = getDownloadUrl(authConfig.keepitEnv, result);

        return {
            result: { downloadUrl },
            success: true,
            messages: []
        };
    } catch (error) {
        logger.error(`[DOWNLOAD_ZIP] Error getting zip download url: ${JSON.stringify(error)}`);
        throw error;
    }
};
