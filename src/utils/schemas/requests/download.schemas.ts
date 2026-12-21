import { z } from 'zod';
import { ConnectorGuidSchema } from '../entities/connector.schemas.js';
import { RestoreItemSchema } from './restore.schemas.js';
import { isUdtOneOf, UDTO365 } from '../../../udt/index.js';

/**
 * Mailbox top-level folder containers PST export is offered for — mirrors
 * `PST_DOWNLOADABLE_UDTS` in the webapp's `browsing.helper.ts`.
 */
const PST_DOWNLOADABLE_UDTS: readonly number[] = [
    UDTO365.Outlook,
    UDTO365.EWSNotesFolder,
    UDTO365.Calendar,
    UDTO365.EWSAppointmentsFolder,
    UDTO365.Contacts,
    UDTO365.EWSContactsFolder,
    UDTO365.Tasks,
    UDTO365.EWSTasksFolder,
    UDTO365.InPlaceArchive
];

export const DownloadItemRequestSchema = z.object({
    url: z.string()
});

export const DownloadPstRequestSchema = z.object({
    device: ConnectorGuidSchema,
    /**
     * The mailbox folder container, verbatim from search_snapshot_data. Both the UDT
     * (must be a PST-exportable mailbox folder) and the `/download/` url it carries are
     * validated here, since both come straight from the tool arguments.
     */
    item: RestoreItemSchema
        .refine(
            item => isUdtOneOf(Number(item.meta.udt) || 0, PST_DOWNLOADABLE_UDTS),
            'PST export is only available for Exchange mailbox folder containers (Outlook, Calendar, Contacts, Tasks, Notes, In-Place Archive).'
        )
        .refine(
            item => typeof item.content._url === 'string' && item.content._url.startsWith('/download/'),
            'The item carries no /download/ url — pass it verbatim from search_snapshot_data.'
        ),
    /** Snapshot to export from; defaults to the connector's latest snapshot. */
    snaptime: z.iso.datetime().optional()
});

export const DownloadZipRequestSchema = z.object({
    deviceId: ConnectorGuidSchema,
    tstamp: z.iso.datetime(),
    id: z.array(z.string()).min(1)
});
