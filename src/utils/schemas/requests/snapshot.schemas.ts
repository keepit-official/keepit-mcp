import { z } from 'zod';
import { ConnectorGuidSchema } from '../entities/connector.schemas.js';

export const LatestSnapshotRequestSchema = z.object({
    guid: ConnectorGuidSchema
});

export const SnapshotRangeRequestSchema = z.object({
    guid: ConnectorGuidSchema,
    start: z.iso.datetime().optional(),
    span: z.iso.duration().default('P7D'),
    reverse: z.boolean().default(false),
    count: z.number().int().min(1).max(99).default(99)
});
