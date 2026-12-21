/**
 * "Did the restore actually restore anything?" — the real outcome of a finished job,
 * ported from the KART MCP server's `deriveJobOutcome` (`helpers/job-outcome.helper.ts`).
 *
 * The Keepit job engine stamps a job's `failed` timestamp when ANY single item fails, so a
 * site restore that succeeded except for one unresolvable permission object is, at the flag
 * level, indistinguishable from a restore that restored nothing. This helper therefore never
 * trusts the `failed` flag alone: it cross-references it against the job statistics, and only
 * reports `completed_with_errors` when there is positive evidence that items were actually
 * restored. A restore that ran and restored zero items is never reported as a success.
 */
import { getJob, getJobStatsSettings } from '../../api/jobs-api.js';
import { normalizeArrayResponse } from '../../helpers/fetch.helper.js';
import { logger } from '../../logger/logger.js';
import { makeRequest } from '../../helpers/make-request.helper.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import type { IRestoreJobSummary } from '../restore/restore.interfaces.js';
import type { z } from 'zod';
import type { CheckRestoreOutcomeSchema } from '../../utils/schemas/requests/job.schemas.js';

type CheckRestoreOutcomeRequest = z.infer<typeof CheckRestoreOutcomeSchema>;

interface IJobStat {
    name: string;
    value: string;
}

/** Job restore/backup progress counters. Restore and backup jobs report under DIFFERENT names. */
const RESTORED_COUNTER_NAMES = ['files_restored', 'folders_restored'];
const BACKED_UP_COUNTER_NAMES = ['files_backed_up', 'folders_backed_up'];
const FAILED_COUNTER_NAMES = ['files_failed', 'folders_failed'];
const FAIL_REASON_STAT = 'fail_reason';

/** Cap on error lines surfaced in the detail — a failed site restore can list thousands. */
const MAX_ERROR_LINES = 25;

export type TRestoreOutcomeStatus =
    | 'in_progress'
    | 'succeeded'
    | 'completed_with_errors'
    | 'failed'
    | 'cancelled';

export interface IRestoreOutcomeCounts {
    /** Items with positive "written" evidence — restored + backed-up counters combined. */
    restored: number;
    /** Items the stats explicitly counted as failed. */
    failed: number;
    filesRestored: number;
    foldersRestored: number;
    filesBackedUp: number;
    foldersBackedUp: number;
    filesFailed: number;
    foldersFailed: number;
}

export interface IRestoreOutcome {
    status: TRestoreOutcomeStatus;
    /** False only while the job is still running. */
    finished: boolean;
    counts: IRestoreOutcomeCounts;
    /** The engine's `fail_reason` stat, when present. */
    failReason?: string;
    /** Capped (<= 25) list of error lines gathered from the failure stats. */
    errors: string[];
    /** ISO timestamp the engine stamped `failed`, when present. */
    failedAt?: string;
}

const toStatMap = (stats: IJobStat[]): Map<string, string> =>
    new Map(stats.map(stat => [stat.name, stat.value]));

const sumCounters = (statMap: Map<string, string>, names: string[]): number =>
    names.reduce((total, name) => total + (Number(statMap.get(name)) || 0), 0);

/** Gather human-readable error lines from the `fail_reason` and any `*_error` stats, capped. */
const collectErrorLines = (stats: IJobStat[]): string[] => {
    const lines: string[] = [];

    for (const stat of stats) {
        const name = stat.name.toLowerCase();
        const isErrorStat = name === FAIL_REASON_STAT || name.includes('fail_reason')
            || name.endsWith('_error') || name === 'error';

        if (!isErrorStat || !stat.value) continue;

        for (const line of stat.value.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed) lines.push(trimmed);
        }
    }

    return lines.slice(0, MAX_ERROR_LINES);
};

/**
 * A job is running while its presence-only `active` element is set (`''`) or reported as the
 * boolean `true`, AND no terminal timestamp (failed/succeeded/cancelled) has been stamped yet.
 */
const isJobRunning = (job: IRestoreJobSummary): boolean =>
    (job.active === true || job.active === '')
    && !job.failed && !job.succeeded && !job.cancelled;

/**
 * Classify a finished (or still-running) job's REAL outcome from its detail + statistics.
 *
 * Conservative on purpose: `completed_with_errors` is only reached with positive evidence that
 * items were restored (restored/backed-up counters > 0); a job the API flagged failed with no
 * such evidence stays `failed`. A restore that restored nothing is never called a success.
 */
export const deriveJobOutcome = (
    job: IRestoreJobSummary,
    stats: IJobStat[]
): IRestoreOutcome => {
    const statMap = toStatMap(stats);

    const filesRestored = Number(statMap.get('files_restored')) || 0;
    const foldersRestored = Number(statMap.get('folders_restored')) || 0;
    const filesBackedUp = Number(statMap.get('files_backed_up')) || 0;
    const foldersBackedUp = Number(statMap.get('folders_backed_up')) || 0;
    const filesFailed = Number(statMap.get('files_failed')) || 0;
    const foldersFailed = Number(statMap.get('folders_failed')) || 0;

    const restoredItems = sumCounters(statMap, RESTORED_COUNTER_NAMES)
        + sumCounters(statMap, BACKED_UP_COUNTER_NAMES);
    const failedItems = sumCounters(statMap, FAILED_COUNTER_NAMES);
    const failReason = statMap.get(FAIL_REASON_STAT) || undefined;

    const counts: IRestoreOutcomeCounts = {
        restored: restoredItems,
        failed: failedItems,
        filesRestored,
        foldersRestored,
        filesBackedUp,
        foldersBackedUp,
        filesFailed,
        foldersFailed
    };

    if (isJobRunning(job)) {
        return { status: 'in_progress', finished: false, counts, failReason, errors: collectErrorLines(stats) };
    }

    const wasCancelled = Boolean(job.cancelled) || String(job.state ?? '').toLowerCase() === 'cancelled';
    // Cross-reference: the failed flag OR a positive failed-item count both count as failure evidence.
    const hasFailureEvidence = Boolean(job.failed) || failedItems > 0;

    let status: TRestoreOutcomeStatus;
    if (wasCancelled) {
        status = 'cancelled';
    } else if (!hasFailureEvidence) {
        status = 'succeeded';
    } else if (restoredItems > 0) {
        // Something DID restore alongside the failures — the only case worth "with errors".
        status = 'completed_with_errors';
    } else {
        // Flagged failed with nothing restored (or no stats at all) — never dress this up as success.
        status = 'failed';
    }

    return {
        status,
        finished: true,
        counts,
        failReason,
        errors: collectErrorLines(stats),
        ...job.failed ? { failedAt: job.failed } : {}
    };
};

const buildOutcomeMessage = (jobId: string, outcome: IRestoreOutcome): string => {
    const { restored, failed } = outcome.counts;
    const reasonSuffix = outcome.failReason ? ` Reason: ${outcome.failReason}` : '';

    switch (outcome.status) {
        case 'in_progress':
            return `Restore job ${jobId} is still running (${restored} item(s) processed so far). `
                + 'Call check_restore_outcome again once it finishes to get the final outcome.';
        case 'succeeded':
            return `Restore job ${jobId} succeeded — ${restored} item(s) restored, no failures.`;
        case 'completed_with_errors':
            return `Restore job ${jobId} completed with errors: ${failed} item(s) failed, `
                + `${restored} item(s) restored.${reasonSuffix}`;
        case 'cancelled':
            return `Restore job ${jobId} was cancelled — ${restored} item(s) restored before it stopped.`;
        case 'failed':
        default:
            return `Restore job ${jobId} failed — no items were restored.${reasonSuffix}`;
    }
};

/**
 * Tool handler: fetch a job's detail + statistics and report its real outcome.
 *
 * Falls back to statistics embedded in the job detail when `GET /jobs/{id}/stats` fails or
 * returns nothing. Still-running jobs are reported as `in_progress` without being classified.
 */
export const checkRestoreOutcome = async (
    authConfig: IAuthConfig,
    request: CheckRestoreOutcomeRequest
) => {
    try {
        const jobRequest = getJob(authConfig.keepitGuid, request.guid, request.jobId);
        const { job } = await makeRequest(jobRequest.requestConfig, authConfig, jobRequest.applyDataCallback);

        if (!job) {
            throw new Error(`Job ${request.jobId} was not found on connector ${request.guid}.`);
        }

        let stats: IJobStat[] = [];
        try {
            const statsRequest = getJobStatsSettings(authConfig.keepitGuid, request.guid, request.jobId);
            stats = await makeRequest(statsRequest.requestConfig, authConfig, statsRequest.applyDataCallback);
        } catch (statsError) {
            logger.warn(`[JOB_OUTCOME] Stats endpoint failed for job ${request.jobId}, falling back to embedded stats: `, statsError);
        }

        // Fall back to the statistics carried on the job detail itself.
        if (!stats?.length) {
            stats = normalizeArrayResponse(job.stats?.stat);
        }

        const outcome = deriveJobOutcome(job, stats);

        return {
            result: {
                jobId: request.jobId,
                connectorGuid: request.guid,
                ...outcome
            },
            success: true,
            messages: [buildOutcomeMessage(request.jobId, outcome)]
        };
    } catch (error) {
        logger.error(`[JOB_OUTCOME] Failed to derive outcome for job ${request.jobId}: `, error);
        throw error;
    }
};
