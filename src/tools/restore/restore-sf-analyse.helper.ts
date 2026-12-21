/**
 * Salesforce related-records pre-restore analysis — the MCP equivalent of the webapp's
 * `generateRelatedRecordsRestoreJob` + `transformJobStatsToRecords`
 * (`app/src/components/connectors/salesforce/sf-restore/common/related-records/`).
 *
 * The webapp listens on a chunked `GET /vqueues/analyse-{suffix}` stream for
 * `analyse-update` / `analyse-done` events; a headless server can't hold that stream
 * open across tool calls, so this port polls the job until it stops being active
 * (bounded by `maxWaitSeconds`) and then reads `GET /jobs/{id}/stats`.
 */
import { createJob, getJob, getJobStatsSettings } from '../../api/jobs-api.js';
import { logger } from '../../logger/logger.js';
import { makeRequest } from '../../helpers/make-request.helper.js';
import { randomLowerAlphanumeric } from '../../helpers/random.helper.js';
import { getItemPath, normalizeUdt } from './restore-paths.helper.js';
import { UDTSF } from '../../udt/index.js';
import {
    assertItemsBelongToConnector,
    buildSfRestoreRecords,
    resolveConnector,
    resolveSnapshot
} from './restore-tools.helper.js';
import { CLOUD_TYPES } from './restore.constants.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import type { ICreateJobBody, IRestoreItemInput } from './restore.interfaces.js';
import type { z } from 'zod';
import type { AnalyzeSfRelatedRecordsRequestSchema } from '../../utils/schemas/requests/restore.schemas.js';

type TAnalyzeParams = z.infer<typeof AnalyzeSfRelatedRecordsRequestSchema>;

const COUNT_PREFIX = 'analyse_num_records_added__';
const SIZE_PREFIX = 'analyse_size_records_added__';
const FILE_SIZE_KEYS = [
    'analyse_size_files_added_Documents',
    'analyse_size_files_added_Attachments',
    'analyse_size_files_added_RichTextFields'
];
const POLL_INTERVAL_MS = 3000;

/** 20 chars of `[a-z0-9]` — same recipe as the webapp's `randomString(20).toLowerCase()`. */
const generateVQueueSuffix = () => randomLowerAlphanumeric(20);

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Mirrors `transformJobStatsToRecords` (minus the UI-only selection bookkeeping). */
const transformStats = (
    stats: { name: string; value: string; }[],
    deletedRecordsCounts?: Record<string, number>
) => {
    let attachmentsAndDocumentsSize = 0;
    let totalRecordsSize = 0;

    const records = stats.reduce<{ name: string; count: number; size: number; }[]>((acc, stat) => {
        if (FILE_SIZE_KEYS.includes(stat.name)) {
            attachmentsAndDocumentsSize += +stat.value;
            return acc;
        }

        if (!stat.name.includes(COUNT_PREFIX)) return acc;

        const name = stat.name.replace(COUNT_PREFIX, '');
        const sizeStat = stats.find(candidate => candidate.name === SIZE_PREFIX + name);
        const size = sizeStat ? +sizeStat.value : 0;

        totalRecordsSize += size;
        // Analyse stats report 0 added records for deleted items — take their count
        // from the selection instead, like the webapp's deletedRecordsCounts.
        acc.push({ name, count: deletedRecordsCounts?.[name] ?? +stat.value, size });

        return acc;
    }, []);

    const analyseError = stats.find(stat => stat.name === 'analyse_error')?.value;

    return { records, totalRecordsSize, attachmentsAndDocumentsSize, analyseError };
};

export const analyzeSfRelatedRecords = async (
    authConfig: IAuthConfig,
    params: TAnalyzeParams
) => {
    try {
        const items = params.items as IRestoreItemInput[];

        assertItemsBelongToConnector(params.device, items);

        const connector = await resolveConnector(authConfig, params.device);

        if (connector.type !== CLOUD_TYPES.SFORCE) {
            throw new Error(`analyze_sf_related_records only works on Salesforce connectors; "${connector.name}" is ${connector.type}.`);
        }

        const nonRecords = items.filter(item => normalizeUdt(item.meta.udt) !== UDTSF.SFSObjectRecord);
        if (nonRecords.length) {
            throw new Error(
                'Every item must be a Salesforce SObject record; these are not: '
                + nonRecords.map(item => item.id).join(', ')
            );
        }

        const { snapshot } = await resolveSnapshot(authConfig, params.device, items, params.snaptime);
        const restoreRecords = buildSfRestoreRecords(items);

        const jobBody: ICreateJobBody = {
            description: 'Related records analyze initiate',
            type: 'analyse',
            immediate: true,
            priority: 1,
            commands: {
                analyse: {
                    AnalyseConfig: {
                        VQueueNameSuffix: generateVQueueSuffix(),
                        Action: 'CountIncludedRecordsForRestore',
                        SnapshotId: snapshot.root,
                        Rules: {
                            RestoreRelated: String(params.restoreRelated ?? true),
                            RestoreRecords: restoreRecords
                        }
                    }
                }
            }
        };

        const createRequest = createJob(authConfig.keepitGuid, params.device, jobBody);
        const createdJob = await makeRequest(createRequest.requestConfig, authConfig, createRequest.applyDataCallback);

        // Poll until the analyse job finishes or the wait budget runs out. `GET jobs/{id}`
        // reports `active` as a real boolean (true while running, false once finished) —
        // unlike the presence-only elements elsewhere in the job XML, so anything other
        // than an explicit `true` means the analysis is done.
        const maxWaitMs = (params.maxWaitSeconds ?? 30) * 1000;
        const startedAt = Date.now();
        let completed = false;

        while (Date.now() - startedAt < maxWaitMs) {
            await delay(POLL_INTERVAL_MS);

            const jobRequest = getJob(authConfig.keepitGuid, params.device, createdJob.jobId);
            const { job } = await makeRequest(jobRequest.requestConfig, authConfig, jobRequest.applyDataCallback);

            if (job?.active !== true) {
                completed = true;
                break;
            }
        }

        // Analyse stats report 0 added records for deleted items, so their per-object
        // counts come from the selection itself (webapp: sf-multistep-restore-state.hook.ts).
        const deletedRecordsCounts = items[0].deleted
            ? items.reduce<Record<string, number>>((acc, item) => {
                const objectName = getItemPath(item.id).split('/')[2];

                acc[objectName] = (acc[objectName] ?? 0) + 1;

                return acc;
            }, {})
            : undefined;

        const statsRequest = getJobStatsSettings(authConfig.keepitGuid, params.device, createdJob.jobId);
        const stats = await makeRequest(statsRequest.requestConfig, authConfig, statsRequest.applyDataCallback);
        const { records, totalRecordsSize, attachmentsAndDocumentsSize, analyseError } =
            transformStats(stats, deletedRecordsCounts);

        return {
            result: {
                jobId: createdJob.jobId,
                completed,
                records,
                totalRecords: records.reduce((sum, record) => sum + record.count, 0),
                totalRecordsSize,
                attachmentsAndDocumentsSize,
                ...analyseError ? { analyseError } : {}
            },
            success: true,
            messages: [
                completed
                    ? `Analysis finished: ${records.length} SObject(s) would gain records in this restore.`
                    : `Analysis job ${createdJob.jobId} is still running after ${params.maxWaitSeconds ?? 30}s — `
                    + 'the counts below are partial. Re-run the tool or check the job later.',
                ...analyseError ? [`The backend reported an analysis error: ${analyseError}`] : []
            ]
        };
    } catch (error) {
        logger.error(`[SF_ANALYSE] Error analyzing related records on ${params.device}`, error);
        throw error;
    }
};
