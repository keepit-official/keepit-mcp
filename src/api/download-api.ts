import type { IHeaderResponse, IMakeRequestHeaderParams } from '../helpers/interfaces/make-request.interface.js';
import { generateXmlBody } from '../helpers/xml-helper.js';
import type { IPostZipDownloadBody } from './api-types/download-api.js';

/**
 * PST existence probe: `HEAD {itemUrl}:pst` → the `x-tcache` response header is the
 * literal `exists` when the PST is already materialized in the transcode cache.
 * Ported from KeepitWebApp `checkPstLinkExists` / `headRequestHeader`.
 */
export const headPstProbe = (itemUrl: string) => {
    const requestConfig: IMakeRequestHeaderParams = {
        url: `${itemUrl}:pst`,
        method: 'HEAD',
        includeHeaders: true
    };

    const applyDataCallback = (response: IHeaderResponse) => response.headers.get('x-tcache');

    return { requestConfig, applyDataCallback };
};

/**
 * Kicks off server-side PST generation (a `pstrestore` job): `GET {itemUrl}:pst` with
 * the three `x-object-*` / `x-alternative-name` headers. The response body is ignored —
 * the webapp fires this without awaiting. Ported from `sendPstLinkToGenerate` /
 * `getDownloadPstLink`.
 */
export const requestPstGeneration = (itemUrl: string, headers: Record<string, string>) => {
    const requestConfig = {
        url: `${itemUrl}:pst`,
        headers
    };

    const applyDataCallback = (ignoredResponse: string) => null;

    return { requestConfig, applyDataCallback };
};

export const postZipDownload = (userId: string, deviceId: string, downloadConfig: IPostZipDownloadBody) => {
    const requestConfig: IMakeRequestHeaderParams = {
        url: `/users/${userId}/devices/${deviceId}/downloads`,
        method: 'POST',
        body: generateXmlBody(downloadConfig, 'config'),
        includeHeaders: true
    };

    const applyDataCallback = (response: IHeaderResponse) => response.headers.get('location') || '';

    return {
        requestConfig,
        applyDataCallback
    };
};
