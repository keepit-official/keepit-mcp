import 'dotenv/config';

import type { TEnvType } from './environments.helper.js';
import { getUserId, getUserRole } from '../tools/account/account-tools.helper.js';
import { logger } from '../logger/logger.js';
import { Base64 } from 'js-base64';
import { getHashedUserGuid } from './hash-guid.helper.js';

export interface IAuthConfig {
    keepitLogin: string;
    keepitPass: string;
    keepitEnv: TEnvType;
    keepitGuid: string;
    sessionId: string;
    sessionStartTime: number;
    userRole: string;
    authToken: string;
};

export const setupAuthConfig = async () => {
    try {
        const sessionStartTime = Date.now();

        const user = process.env.KEEPIT_USER || '';
        const pass = process.env.KEEPIT_PASS || '';
        const authToken = Base64.encode(`${user}:${pass}`);

        const authConfig: IAuthConfig = {
            keepitLogin: user,
            keepitPass: pass,
            keepitEnv: process.env.KEEPIT_ENV as TEnvType || 'unknown',
            sessionId: '',
            sessionStartTime,
            authToken,
            keepitGuid: '',
            userRole: ''
        };

        authConfig.keepitGuid = await getUserId(authConfig);
        authConfig.sessionId = getHashedUserGuid(authConfig.keepitGuid, authConfig.keepitLogin);
        const userRole = await getUserRole(authConfig);
        authConfig.userRole = userRole.split(':')[0];

        // Check for required environment variables
        const { keepitLogin, keepitPass, keepitEnv, keepitGuid } = authConfig;

        logger.info('Environment check:');
        logger.info(`KEEPIT_USER: ${keepitLogin}`);
        logger.info(`KEEPIT_PASS: ${keepitPass ? '[REDACTED]' : 'not set'}`);
        logger.info(`KEEPIT_ENV: ${keepitEnv}`);
        logger.info(`KEEPIT_GUID: ${keepitGuid}`);

        if (!keepitLogin || !keepitPass || !keepitEnv || !keepitGuid) {
            const error = new Error(
                'Missing required environment variables: \n'
                + 'KEEPIT_USER: ' + !!keepitLogin + '; \n'
                + 'KEEPIT_PASS: ' + !!keepitPass + '; \n'
                + 'KEEPIT_ENV: ' + !!keepitEnv + '; \n'
                + 'KEEPIT_GUID: ' + !!keepitGuid + '; \n'
            );
            logger.error(error.message);
            throw error;
        }

        // Build the URL we want
        const keepitUrl = 'https://' + keepitEnv + '.keepit.com/';
        logger.info(`Using base Keepit URL: ${keepitUrl}`);

        return authConfig;
    } catch (error) {
        console.error('Failed to generate auth config:', error);
        throw error;
    }
};

/**
 * Creates a modified auth config with the customer's GUID instead of the partner's.
 * This allows partner tools to receive managed customer information while using the partner's credentials.
 */
export const resolveCustomerAuthConfig = (
    customerGuid: string,
    partnerAuthConfig: IAuthConfig
): IAuthConfig => {
    return {
        ...partnerAuthConfig,
        keepitGuid: customerGuid
    };
};
