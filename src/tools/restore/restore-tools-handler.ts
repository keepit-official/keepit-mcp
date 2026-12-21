import type { CallToolRequest } from '@modelcontextprotocol/sdk/types.js';
import type { ToolHandlers } from '../tools.interfaces.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import { createToolHandler } from '../../helpers/tool.helper.js';
import {
    AnalyzeSfRelatedRecordsRequestSchema,
    CheckRestoreAvailabilityRequestSchema,
    RestoreEntraGroupRequestSchema,
    RestoreEntraUserRequestSchema,
    RestoreM365MailboxRequestSchema,
    RestoreM365OnedriveRequestSchema,
    RestoreSharepointItemRequestSchema,
    RestoreSharepointSiteRequestSchema,
    RestoreSfFilesRequestSchema,
    RestoreSnapshotItemsRequestSchema,
    SearchSfFileOwnersRequestSchema
} from '../../utils/schemas/requests/restore.schemas.js';
import { checkRestoreAvailability, restoreSnapshotItems } from './restore-tools.helper.js';
import { restoreEntraGroup, restoreEntraUser } from './restore-entra.helper.js';
import { restoreSharepointItem, restoreSharepointSite } from './restore-sharepoint.helper.js';
import { restoreM365Mailbox, restoreM365OnedriveData } from './restore-m365-filtered.helper.js';
import { restoreSfFiles, searchSfFileOwners } from './restore-sf-files.helper.js';
import { analyzeSfRelatedRecords } from './restore-sf-analyse.helper.js';

export const RESTORE_TOOLS_HANDLER: ToolHandlers = {
    check_restore_availability: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'check_restore_availability',
            toolRequest: request,
            toolHandler: checkRestoreAvailability,
            validationSchema: CheckRestoreAvailabilityRequestSchema,
            authConfig
        }),
    restore_snapshot_items: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'restore_snapshot_items',
            toolRequest: request,
            toolHandler: restoreSnapshotItems,
            validationSchema: RestoreSnapshotItemsRequestSchema,
            authConfig
        }),
    search_sf_file_owners: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'search_sf_file_owners',
            toolRequest: request,
            toolHandler: searchSfFileOwners,
            validationSchema: SearchSfFileOwnersRequestSchema,
            authConfig
        }),
    restore_sf_files: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'restore_sf_files',
            toolRequest: request,
            toolHandler: restoreSfFiles,
            validationSchema: RestoreSfFilesRequestSchema,
            authConfig
        }),
    analyze_sf_related_records: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'analyze_sf_related_records',
            toolRequest: request,
            toolHandler: analyzeSfRelatedRecords,
            validationSchema: AnalyzeSfRelatedRecordsRequestSchema,
            authConfig
        }),
    restore_entra_user: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'restore_entra_user',
            toolRequest: request,
            toolHandler: restoreEntraUser,
            validationSchema: RestoreEntraUserRequestSchema,
            authConfig
        }),
    restore_entra_group: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'restore_entra_group',
            toolRequest: request,
            toolHandler: restoreEntraGroup,
            validationSchema: RestoreEntraGroupRequestSchema,
            authConfig
        }),
    restore_sharepoint_site: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'restore_sharepoint_site',
            toolRequest: request,
            toolHandler: restoreSharepointSite,
            validationSchema: RestoreSharepointSiteRequestSchema,
            authConfig
        }),
    restore_sharepoint_item: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'restore_sharepoint_item',
            toolRequest: request,
            toolHandler: restoreSharepointItem,
            validationSchema: RestoreSharepointItemRequestSchema,
            authConfig
        }),
    restore_m365_mailbox: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'restore_m365_mailbox',
            toolRequest: request,
            toolHandler: restoreM365Mailbox,
            validationSchema: RestoreM365MailboxRequestSchema,
            authConfig
        }),
    restore_m365_onedrive_data: async (request: CallToolRequest, authConfig: IAuthConfig) =>
        createToolHandler({
            toolName: 'restore_m365_onedrive_data',
            toolRequest: request,
            toolHandler: restoreM365OnedriveData,
            validationSchema: RestoreM365OnedriveRequestSchema,
            authConfig
        })
};
