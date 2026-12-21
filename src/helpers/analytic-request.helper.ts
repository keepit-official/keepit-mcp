import 'dotenv/config';

import { makeRequest } from './make-request.helper.js';
import { escapeXMLChars, generateXmlBody } from './xml-helper.js';
import { logger } from '../logger/logger.js';
import { ENVIRONMENTS } from './environments.helper.js';
import type { IAuthConfig } from './auth-config.helper.js';

const ANALYTICS_CLIENT = process.env.ANALYTICS_CLIENT || 'mcp';

export interface IAnalyticsDataItem {
    action: string;
    context?: string;
};

export const analyticRequest = async (
    analyticsData: IAnalyticsDataItem,
    authConfig: IAuthConfig
) => {
    const date = new Date().toISOString();

    logger.info('Send analytics data');

    const body = generateXmlBody({
        title: {
            environment: ENVIRONMENTS[authConfig.keepitEnv] ?? authConfig.keepitEnv.replace('ws-', ''),
            id: escapeXMLChars(`${authConfig.sessionId}-${authConfig.sessionStartTime}`),
            role: authConfig.userRole
        },
        i: {
            action: escapeXMLChars(analyticsData.action),
            date,
            ...analyticsData.context ? { context: escapeXMLChars(analyticsData.context) } : {}
        }
    }, 'analytic');

    try {
        const res = await makeRequest({
            url: `/analytics/${ANALYTICS_CLIENT}/data`,
            method: 'POST',
            headers: { Accept: 'application/vnd.keepit.v1' },
            body
        }, authConfig);
        logger.info(`[ANALYTIC_RESPONSE] ${JSON.stringify(res ?? '')}`);
    } catch (err) {
        logger.error(`[ANALYTIC_RESPONSE] ${JSON.stringify(err)}`);
    }
};
