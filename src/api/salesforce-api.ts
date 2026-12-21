import { normalizeArrayResponse } from '../helpers/fetch.helper.js';
import { XMLParser } from 'fast-xml-parser';
import xmlParseOptions from '../helpers/fast-xml-parser-options.js';
import type { IHeaderResponse, IMakeRequestHeaderParams } from '../helpers/interfaces/make-request.interface.js';
import type { ISfAssociatedUser } from '../tools/restore/restore.interfaces.js';

const Parser = new XMLParser(xmlParseOptions);

/**
 * Salesforce org users — candidate owners for a restored file.
 *
 * Ported from KeepitWebApp `fetchAssociatedUsers`
 * (`app/src/components/restore/connectors/salesforce/sf-file-type-restore/helper/sf-file-type-restore.helper.ts`):
 * GET with `Accept: application/vnd.keepit.v1`, optional raw `searchString` query,
 * header-based pagination via `x-next-page-token` in both directions.
 */
export const getSalesforceUsers = (
    userId: string,
    deviceId: string,
    searchString?: string,
    nextPageToken?: string
) => {
    const requestConfig: IMakeRequestHeaderParams = {
        url: `/users/${userId}/devices/${deviceId}/salesforce/users${searchString ? '?searchString=' + searchString : ''}`,
        headers: {
            Accept: 'application/vnd.keepit.v1',
            ...nextPageToken ? { 'x-next-page-token': nextPageToken } : {}
        },
        includeHeaders: true
    };

    const applyDataCallback = (response: IHeaderResponse) => {
        const users = normalizeArrayResponse<ISfAssociatedUser>(Parser.parse(response.data)?.users?.user);

        return {
            users,
            nextPageToken: response.headers.get('x-next-page-token') || ''
        };
    };

    return { requestConfig, applyDataCallback };
};
