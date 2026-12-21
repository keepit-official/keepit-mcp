import type { CallToolRequest } from '@modelcontextprotocol/sdk/types.js';
import { createToolHandler } from '../../helpers/tool.helper.js';
import { getDownloadItemUrl, getDownloadPstUrl, getDownloadZipUrl } from './download-tools.helper.js';
import type { ToolHandlers } from '../tools.interfaces.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import {
    DownloadItemRequestSchema,
    DownloadPstRequestSchema,
    DownloadZipRequestSchema
} from '../../utils/schemas/requests/download.schemas.js';

export const DOWNLOAD_ITEMS_HANDLER: ToolHandlers = {
    get_download_item_url: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'get_download_item_url',
            toolRequest: request,
            toolHandler: getDownloadItemUrl,
            validationSchema: DownloadItemRequestSchema,
            authConfig
        }),
    get_download_zip_url: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'get_download_zip_url',
            toolRequest: request,
            toolHandler: getDownloadZipUrl,
            validationSchema: DownloadZipRequestSchema,
            authConfig
        }),
    get_download_pst_url: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'get_download_pst_url',
            toolRequest: request,
            toolHandler: getDownloadPstUrl,
            validationSchema: DownloadPstRequestSchema,
            authConfig
        })
};
