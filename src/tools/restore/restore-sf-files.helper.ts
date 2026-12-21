/**
 * Salesforce file (ContentDocument) restore — the MCP equivalent of the webapp's
 * SF file-type restore dialog (`sf-file-type-restore/`).
 *
 * Unlike the generic selective restore there are no `RestorePaths`: the job carries
 * `Rules.RestoreFiles` with the bare ContentDocument ids, optionally a new owner and
 * records to link the restored files to. Payload shape ported verbatim from
 * `buildSfRestoreTypeConfig` / `sendSFFileTypeRestoreConfig` in
 * `app/src/components/restore/connectors/salesforce/sf-file-type-restore/helper/sf-file-type-restore.helper.ts`.
 */
import { createJob } from '../../api/jobs-api.js';
import { getSalesforceUsers } from '../../api/salesforce-api.js';
import { logger } from '../../logger/logger.js';
import { makeRequest } from '../../helpers/make-request.helper.js';
import { normalizeUdt } from './restore-paths.helper.js';
import { UDTSF } from '../../udt/index.js';
import { logRestoreAudit, RestoreAuditError, restoreAuditOutcomeOf } from './restore-audit.helper.js';
import {
    assertItemsBelongToConnector,
    resolveConnector,
    resolveSfEnvironmentInfo,
    resolveSnapshot
} from './restore-tools.helper.js';
import { CLOUD_TYPES, RESTORE_JOB_ORIGIN } from './restore.constants.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import type { ICreateJobBody, IRestoreItemInput, ISfRestoreFiles } from './restore.interfaces.js';
import type { z } from 'zod';
import type {
    RestoreSfFilesRequestSchema,
    SearchSfFileOwnersRequestSchema
} from '../../utils/schemas/requests/restore.schemas.js';

type TRestoreSfFilesParams = z.infer<typeof RestoreSfFilesRequestSchema>;
type TSearchSfFileOwnersParams = z.infer<typeof SearchSfFileOwnersRequestSchema>;

/**
 * Candidate owners for restored Salesforce files. Wraps
 * `GET /devices/{d}/salesforce/users` with its header-based pagination.
 */
export const searchSfFileOwners = async (
    authConfig: IAuthConfig,
    params: TSearchSfFileOwnersParams
) => {
    try {
        const { requestConfig, applyDataCallback } = getSalesforceUsers(
            authConfig.keepitGuid,
            params.device,
            params.searchString,
            params.nextPageToken
        );

        const { users, nextPageToken } = await makeRequest(requestConfig, authConfig, applyDataCallback);

        return {
            result: {
                users,
                ...nextPageToken ? { nextPageToken } : {}
            },
            success: true,
            messages: [
                `Found ${users.length} Salesforce user(s)${params.searchString ? ` matching "${params.searchString}"` : ''}.`,
                ...nextPageToken ? ['More results available — pass nextPageToken to fetch the next page.'] : []
            ]
        };
    } catch (error) {
        logger.error(`[SF_FILE_OWNERS] Error listing Salesforce users on ${params.device}`, error);
        throw error;
    }
};

/**
 * Schedules an `srestore` job restoring Salesforce files by ContentDocument id.
 * The webapp's "simple" mode is the default; `howToHandleExisting`, `ownerId` and
 * `linkToRecords` correspond to its "advanced" mode (UI-gated there behind
 * `RestoreToOtherLocationCapability`, which the MCP has no machinery to read).
 */
export const restoreSfFiles = async (
    authConfig: IAuthConfig,
    params: TRestoreSfFilesParams
) => {
    const action = 'restore_sf_files';
    const user = authConfig.keepitGuid;
    // Progressively enriched as the connector and snapshot resolve.
    let source = `connector ${params.device}`;
    let target: string | undefined;

    try {
        const items = params.items as IRestoreItemInput[];

        assertItemsBelongToConnector(params.device, items);

        const connector = await resolveConnector(authConfig, params.device);
        source = `${connector.name} (${connector.guid})`;

        if (connector.type !== CLOUD_TYPES.SFORCE) {
            throw new RestoreAuditError(
                `restore_sf_files only works on Salesforce connectors; "${connector.name}" is ${connector.type}.`,
                'refused'
            );
        }

        const nonFiles = items.filter(item => normalizeUdt(item.meta.udt) !== UDTSF.SFDocument);
        if (nonFiles.length) {
            throw new RestoreAuditError(
                'Every item must be a Salesforce file (ContentDocument); these are not: '
                + nonFiles.map(item => item.id).join(', ')
                + '. Use restore_snapshot_items for other Salesforce items.',
                'refused'
            );
        }

        const { snapshot } = await resolveSnapshot(authConfig, params.device, items, params.snaptime);
        source = `${connector.name} (${connector.guid}) snapshot ${snapshot.root}`;
        target = 'InPlace';
        const environmentInfo = await resolveSfEnvironmentInfo(authConfig, params.device);

        // File entries are the bare 18-char ContentDocument ids — the bsearch `name`.
        const restoreFiles: ISfRestoreFiles = {
            ...params.howToHandleExisting
                ? { AlwaysCreateFile: String(params.howToHandleExisting === 'create') }
                : {},
            IncludeFiles: { File: items.map(item => item.name) },
            ...params.ownerId ? { OwnerId: params.ownerId } : {},
            ...params.linkToRecords?.length
                ? {
                    LinkToRecords: {
                        SObject: params.linkToRecords.map(sObject => ({
                            Name: sObject.name,
                            Record: sObject.recordIds
                        }))
                    }
                }
                : {}
        };

        const comment = params.comment?.trim();
        const jobBody: ICreateJobBody = {
            description: `[srestore] ${RESTORE_JOB_ORIGIN} [user] [${connector.type}] {${connector.name}}`,
            type: 'srestore',
            immediate: true,
            priority: 1,
            ...comment ? { comment } : {},
            commands: {
                restore: {
                    RestoreConfig: {
                        SnapshotId: snapshot.root,
                        Rules: {
                            Mode: {
                                FolderRestoreMode: 'DeltaAppend',
                                FileConflictResolutionMode: 'Restore',
                                Method: 'InPlace'
                            },
                            EnvironmentRestoreInfo: environmentInfo,
                            RestoreFiles: restoreFiles
                        }
                    }
                }
            }
        };

        const { requestConfig, applyDataCallback } = createJob(authConfig.keepitGuid, params.device, jobBody);
        const createdJob = await makeRequest(requestConfig, authConfig, applyDataCallback);

        logRestoreAudit({
            action,
            user,
            source,
            target,
            outcome: 'submitted',
            detail: `jobId ${createdJob.jobId}; ${items.length} file(s)`
        });

        return {
            result: {
                jobId: createdJob.jobId,
                connector,
                snapshotId: snapshot.root,
                snapshotTimestamp: snapshot.tstamp,
                fileCount: items.length,
                fileIds: items.map(item => item.name)
            },
            success: true,
            messages: [
                `Scheduled Salesforce file restore job ${createdJob.jobId} on "${connector.name}" for `
                + `${items.length} file(s) from the ${snapshot.tstamp} snapshot.`,
                'Track progress with get_active_jobs. Once the job finishes, call check_restore_outcome '
                + `with jobId ${createdJob.jobId} to confirm how many files were actually restored.`
            ]
        };
    } catch (error) {
        // One audit line per attempt, replacing the old free-form logger.error.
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
