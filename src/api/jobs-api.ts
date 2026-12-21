import { getURLSearchParamsString, normalizeArrayResponse } from '../helpers/fetch.helper.js';
import { XMLParser } from 'fast-xml-parser';
import type {
    IDeviceJobsStatutesCountObject,
    IGetWorkloadSuccessfulJobsCountParams,
    IGetDeviceJobsCountParams,
    IGetFilteredJobsBody,
    IJob,
    IWorkloadJobsStatutesCountResponse,
    IWorkloadJobsCountData
} from './api-types/jobs-api.js';
import type {
    IHeaderResponse,
    IMakeRequestBaseParams,
    IMakeRequestHeaderParams
} from '../helpers/interfaces/make-request.interface.js';
import type { ICreateJobBody, ICreatedJobRef, IRestoreJobDetails } from '../tools/restore/restore.interfaces.js';
import xmlParseOptions from '../helpers/fast-xml-parser-options.js';
import { generateXmlBody } from '../helpers/xml-helper.js';

const Parser = new XMLParser(xmlParseOptions);

export const getJobs = (userId: string, deviceId: string, activeOnly = false) => {
    const requestConfig = {
        url: `/users/${userId}/devices/${deviceId}/jobs`,
        headers: {
            'Content-Type': 'application/xml',
            'active-jobs-only': `${activeOnly}`
        }
    };
    const applyDataCallback = (response: string): IJob[] => {
        const jsonData = Parser.parse(response);
        const jobs = normalizeArrayResponse(jsonData?.jobs?.job);

        return jobs.map(({ priority, ...rest }) => rest);
    };

    return { requestConfig, applyDataCallback };
};

export const getJobsHistory = (
    userId: string,
    deviceId: string,
    body: IGetFilteredJobsBody
) => {
    const requestConfig: IMakeRequestBaseParams = {
        method: 'PUT',
        url: `/users/${userId}/devices/${deviceId}/jobs`,
        headers: {
            'Content-Type': 'application/xml'
        },
        body: generateXmlBody(body, 'filter')
    };
    const applyDataCallback = (response: string) => {
        const jsonData = Parser.parse(response);
        const jobsFromResponse = jsonData?.jobs?.job ?? [];
        const result: IJob[] = [].concat(jobsFromResponse);

        return {
            result,
            success: true,
            errors: [],
            messages: [`Found ${result.length} job history records`]
        };
    };

    return { requestConfig, applyDataCallback };
};

const normalizeJobsCountTypes = (jobs: IDeviceJobsStatutesCountObject[]) => jobs
    .map(job => ({
        ...job,
        scheduled: +job.scheduled,
        'in-progress': +job['in-progress'],
        cancelled: +job.cancelled,
        successful: +job.successful,
        incomplete: +job.incomplete,
        unsuccessful: +job.unsuccessful
    }));

export const getJobsCountSettings = (
    userId: string,
    deviceId: string,
    params: IGetDeviceJobsCountParams
) => {
    const requestConfig: IMakeRequestBaseParams = {
        method: 'GET',
        url: `/users/${userId}/devices/${deviceId}/jobs/count${getURLSearchParamsString(params)}`,
        headers: {
            'Content-Type': 'application/xml'
        }
    };

    const applyDataCallback = (response: string) => {
        const jsonData = Parser.parse(response);

        if (!jsonData) {
            throw new Error('Jobs count items not found in the response');
        }

        const normalizedResponse = normalizeArrayResponse<IDeviceJobsStatutesCountObject>(jsonData['jobs-count']['job-type']);

        return {
            'jobs-count': normalizeJobsCountTypes(normalizedResponse)
        };
    };

    return { requestConfig, applyDataCallback };
};

export const getAggregatedJobsCountSettings = (
    userId: string,
    params: IGetWorkloadSuccessfulJobsCountParams
) => {
    const requestConfig: IMakeRequestBaseParams = {
        method: 'GET',
        url: `/users/${userId}/jobs/count${getURLSearchParamsString(params)}`,
        headers: {
            'Content-Type': 'application/xml'
        }
    };

    const applyDataCallback = (response: string): IWorkloadJobsCountData => {
        const jsonData: IWorkloadJobsStatutesCountResponse = Parser.parse(response);

        if (!jsonData) {
            throw new Error('Aggregated jobs count items not found in the response');
        }

        const normalizedJobsCountData = normalizeArrayResponse(jsonData['jobs-count'].device);

        return {
            'jobs-count': normalizedJobsCountData.map(jobsCountDevice => ({
                ...jobsCountDevice,
                counts: normalizeJobsCountTypes(
                    normalizeArrayResponse(jobsCountDevice.counts['job-type'])
                )
            }))
        };
    };

    return { requestConfig, applyDataCallback };
};

/**
 * Schedules a job on a connector.
 *
 * Ported from KeepitWebApp `app/src/api/jobs-api.ts` (`createJob`): the endpoint
 * expects `Accept: application/vnd.keepit.v1` **without** a `+xml` suffix and
 * without a `Content-Type` header — do not "tidy" those, the API is picky.
 *
 * The webapp discards the response; we read the `location` response header so the
 * caller can hand the new job's guid back to the model.
 */
export const createJob = (userId: string, deviceId: string, body: ICreateJobBody) => {
    const requestConfig: IMakeRequestHeaderParams = {
        url: `/users/${userId}/devices/${deviceId}/jobs`,
        method: 'POST',
        body: generateXmlBody(body, 'job'),
        headers: { Accept: 'application/vnd.keepit.v1' },
        includeHeaders: true
    };

    const applyDataCallback = (response: IHeaderResponse): ICreatedJobRef => {
        const location = response.headers.get('location') ?? '';

        return {
            jobId: location.split('/').filter(Boolean).pop() ?? '',
            location
        };
    };

    return { requestConfig, applyDataCallback };
};

/**
 * Cancels a running job. Ported from KeepitWebApp `putJob` + `cancelRestoreJob`
 * (`app/src/pages/jobs-monitor-page/cancel-job-component/cancel-job-component.tsx`):
 * a PUT with `<job><cancelled>{timestamp}</cancelled></job>` and no Accept /
 * Content-Type headers. The timestamp is "now + 1ms" (agreed with the backend team).
 */
export const cancelJobSettings = (userId: string, deviceId: string, jobId: string) => {
    const cancelledAt = new Date(Date.now() + 1).toISOString();

    const requestConfig: IMakeRequestBaseParams = {
        url: `/users/${userId}/devices/${deviceId}/jobs/${jobId}`,
        method: 'PUT',
        body: generateXmlBody({ cancelled: cancelledAt }, 'job')
    };

    const applyDataCallback = (ignoredResponse: string) => ({ cancelledAt });

    return { requestConfig, applyDataCallback };
};

/**
 * Job statistics — `<stats><stat><name/><value/></stat>…</stats>`, values arrive as
 * strings. Ported from KeepitWebApp `getJobStats` (`app/src/api/jobs-api.ts`).
 */
export const getJobStatsSettings = (userId: string, deviceId: string, jobId: string) => {
    const requestConfig: IMakeRequestBaseParams = {
        url: `/users/${userId}/devices/${deviceId}/jobs/${jobId}/stats`,
        headers: { Accept: 'application/vnd.keepit.v2' }
    };

    const applyDataCallback = (response: string): { name: string; value: string; }[] =>
        normalizeArrayResponse(Parser.parse(response).stats?.stat);

    return { requestConfig, applyDataCallback };
};

/** Single job, including its `commands.restore.RestoreConfig` — used by the "already restoring" pre-flight. */
export const getJob = (userId: string, deviceId: string, jobId: string) => {
    const requestConfig: IMakeRequestBaseParams = {
        url: `/users/${userId}/devices/${deviceId}/jobs/${jobId}`
    };

    const applyDataCallback = (response: string): IRestoreJobDetails => Parser.parse(response);

    return { requestConfig, applyDataCallback };
};

/**
 * Jobs matching a filter. Same endpoint as `getJobsHistory`, but returns the raw
 * job list instead of a tool-shaped envelope, which is what the restore pre-flight needs.
 */
export const getFilteredJobs = (userId: string, deviceId: string, body: IGetFilteredJobsBody) => {
    const requestConfig: IMakeRequestBaseParams = {
        method: 'PUT',
        url: `/users/${userId}/devices/${deviceId}/jobs`,
        headers: { Accept: 'application/vnd.keepit.v4' },
        body: generateXmlBody(body, 'filter')
    };

    const applyDataCallback = (response: string): IJob[] =>
        normalizeArrayResponse(Parser.parse(response).jobs?.job);

    return { requestConfig, applyDataCallback };
};
