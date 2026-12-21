import {
    getDeviceMonitoringDiagram,
    getBackupSummarySettings,
    getAggregatedBackupSummarySettings,
    getAggregatedMonitoringDiagram,
    getMonitoringAnomalies as getMonitoringAnomaliesRequest,
    getMonitoringAnomaly as getMonitoringAnomalyRequest,
    getMonitoringAnomaliesCount as getMonitoringAnomaliesCountRequest
} from '../../api/monitoring-api.js';
import type { IAuthConfig } from '../../helpers/auth-config.helper.js';
import { makeRequest } from '../../helpers/make-request.helper.js';
import { logger } from '../../logger/logger.js';
import type {
    SnapshotCoverageHistoryRequestSchema,
    MonitoringBackupSummaryRequestSchema,
    MonitoringAggregatedBackupSummaryRequestSchema,
    AggregatedSnapshotCoverageHistoryRequestSchema,
    MonitoringAnomaliesCountRequestSchema,
    MonitoringAnomaliesRequestSchema,
    MonitoringAnomalyRequestSchema
} from '../../utils/schemas/requests/monitoring.schemas.js';
import type { z } from 'zod';

type SnapshotCoverageHistoryRequest = z.infer<typeof SnapshotCoverageHistoryRequestSchema>;
type AggregatedSnapshotCoverageHistoryRequest = z.infer<typeof AggregatedSnapshotCoverageHistoryRequestSchema>;
type MonitoringBackupSummaryRequest = z.infer<typeof MonitoringBackupSummaryRequestSchema>;
type MonitoringAggregatedBackupSummaryRequest = z.infer<typeof MonitoringAggregatedBackupSummaryRequestSchema>;
type MonitoringAnomaliesCountRequest = z.infer<typeof MonitoringAnomaliesCountRequestSchema>;
type MonitoringAnomaliesRequest = z.infer<typeof MonitoringAnomaliesRequestSchema>;
type MonitoringAnomalyRequest = z.infer<typeof MonitoringAnomalyRequestSchema>;

export const getSnapshotCoverageHistory = async (authConfig: IAuthConfig, request: SnapshotCoverageHistoryRequest) => {
    try {
        logger.info(`[MONITORING] Getting backup coverage history for ${request.guid}:`);

        const {
            guid: deviceId,
            ...restParams
        } = request;
        const { requestConfig, applyDataCallback } = getDeviceMonitoringDiagram(
            authConfig.keepitGuid,
            deviceId,
            'snapshot-coverage',
            restParams
        );
        const diagrams = await makeRequest(requestConfig, authConfig, applyDataCallback);

        return {
            result: { diagrams },
            success: true,
            messages: ['Retrieved backup coverage history diargam data for each data area.']
        };
    } catch (error) {
        logger.error('[MONITORING] Error getting backup coverage history:', error);
        throw error;
    }
};

export const getAggregatedSnapshotCoverageHistory = async (authConfig: IAuthConfig, request: AggregatedSnapshotCoverageHistoryRequest) => {
    try {
        logger.info(`[MONITORING] Getting aggregated backup coverage history for ${request.type} connector type:`);

        const {
            ...restParams
        } = request;
        const { requestConfig, applyDataCallback } = getAggregatedMonitoringDiagram(
            authConfig.keepitGuid,
            restParams
        );
        const diagrams = await makeRequest(requestConfig, authConfig, applyDataCallback);

        return {
            result: { diagrams },
            success: true,
            messages: ['Retrieved aggregated backup coverage history diargam data for each data area.']
        };
    } catch (error) {
        logger.error('[MONITORING] Error getting aggregated backup coverage history:', error);
        throw error;
    }
};

export const getBackupSummary = async (authConfig: IAuthConfig, request: MonitoringBackupSummaryRequest) => {
    try {
        logger.info(`[MONITORING] Getting backup summary data for ${request.guid}`);

        const { requestConfig, applyDataCallback } = getBackupSummarySettings(
            authConfig.keepitGuid,
            request.guid,
            { raw: request.raw }
        );
        const backupSummary = await makeRequest(requestConfig, authConfig, applyDataCallback);

        return {
            result: { ...backupSummary },
            success: true,
            guid: request.guid,
            messages: ['Retrieved backup summary data']
        };
    } catch (error) {
        logger.error('[MONITORING] Error getting backup summary data:', error);
        throw error;
    }
};

export const getAggregatedBackupSummary = async (authConfig: IAuthConfig, params: MonitoringAggregatedBackupSummaryRequest) => {
    try {
        logger.info(`[MONITORING] Getting aggregated backup summary data for ${params?.type ?? 'all connectors'}`);

        const { requestConfig, applyDataCallback } = getAggregatedBackupSummarySettings(
            authConfig.keepitGuid,
            params
        );
        const backupSummary = await makeRequest(requestConfig, authConfig, applyDataCallback);

        return {
            result: { 'backup-summary': backupSummary },
            success: true,
            messages: ['Retrieved aggregated backup summary data']
        };
    } catch (error) {
        logger.error('[MONITORING] Error getting aggregated backup summary data:', error);
        throw error;
    }
};

export const getMonitoringAnomaliesCount = async (authConfig: IAuthConfig, request: MonitoringAnomaliesCountRequest) => {
    try {
        logger.info(`[MONITORING] Getting anomalies count for ${request?.type ?? 'all connectors'}`);

        const { requestConfig, applyDataCallback } = getMonitoringAnomaliesCountRequest(
            authConfig.keepitGuid,
            request
        );
        const devices = await makeRequest(requestConfig, authConfig, applyDataCallback);

        return {
            result: { devices },
            success: true,
            messages: ['Retrieved monitoring anomalies count data']
        };
    } catch (error) {
        logger.error('[MONITORING] Error getting monitoring anomalies count data:', error);
        throw error;
    }
};

export const getMonitoringAnomalies = async (authConfig: IAuthConfig, request: MonitoringAnomaliesRequest) => {
    try {
        logger.info(`[MONITORING] Getting anomalies for ${request.guid}`);

        const { requestConfig, applyDataCallback } = getMonitoringAnomaliesRequest(
            authConfig.keepitGuid,
            request.guid,
            { from: request.from, to: request.to }
        );
        const anomalies = await makeRequest(requestConfig, authConfig, applyDataCallback);

        return {
            result: { anomalies },
            success: true,
            guid: request.guid,
            messages: ['Retrieved monitoring anomalies data']
        };
    } catch (error) {
        logger.error('[MONITORING] Error getting monitoring anomalies data:', error);
        throw error;
    }
};

export const getMonitoringAnomaly = async (authConfig: IAuthConfig, request: MonitoringAnomalyRequest) => {
    try {
        logger.info(`[MONITORING] Getting details for anomaly ${request.anomalyGuid}`);

        const { requestConfig, applyDataCallback } = getMonitoringAnomalyRequest(
            authConfig.keepitGuid,
            request.guid,
            request.anomalyGuid
        );
        const anomaly = await makeRequest(requestConfig, authConfig, applyDataCallback);

        return {
            result: { anomaly },
            success: true,
            guid: request.guid,
            anomalyGuid: request.anomalyGuid,
            messages: ['Retrieved monitoring anomaly data']
        };
    } catch (error) {
        logger.error('[MONITORING] Error getting monitoring anomaly data:', error);
        throw error;
    }
};
