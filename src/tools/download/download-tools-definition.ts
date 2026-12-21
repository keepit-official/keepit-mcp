import type { IToolRequiredAcl } from '../../helpers/acl.helper.js';
import { READ_ONLY_TOOL_ANNOTATIONS, JOB_CREATING_TOOL_ANNOTATIONS, type AnnotatedTool } from '../tool-annotations.js';

const GET_DOWNLOAD_ITEM_URL_TOOL = {
    name: 'get_download_item_url',
    title: 'Get item download URL',
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    description: 'Get the valid url to download item',
    inputSchema: {
        type: 'object',
        properties: {
            url: {
                type: 'string',
                description: 'The pathname to download item. For example: /download/itemName'
            }
        },
        required: ['url']
    },
    outputSchema: {
        type: 'object',
        required: ['downloadUrl'],
        properties: {
            downloadUrl: {
                type: 'string',
                description: 'A valid url to download item'
            }
        }
    }
} as const satisfies AnnotatedTool;

const GET_DOWNLOAD_ZIP_URL_TOOL = {
    name: 'get_download_zip_url',
    title: 'Get ZIP download URL',
    annotations: JOB_CREATING_TOOL_ANNOTATIONS,
    description: 'Get the valid url to download several items as zip archive',
    inputSchema: {
        type: 'object',
        properties: {
            deviceId: {
                type: 'string',
                description: 'GUID of the connector/device whose items you want to download'
            },
            tstamp: {
                type: 'string',
                description: 'ISO 8601 timestamp when the snapshot was created'
            },
            id: {
                type: 'array',
                items: {
                    type: 'string',
                    description: 'Unique item id'
                }
            }
        },
        required: ['deviceId', 'tstamp', 'id']
    },
    outputSchema: {
        type: 'object',
        required: ['downloadUrl'],
        properties: {
            downloadUrl: {
                type: 'string',
                description: 'A valid url to download zip archive'
            }
        }
    }
} as const satisfies AnnotatedTool;

const GET_DOWNLOAD_PST_URL_TOOL = {
    name: 'get_download_pst_url',
    title: 'Get PST download URL',
    annotations: JOB_CREATING_TOOL_ANNOTATIONS,
    description:
        'Export an Exchange mailbox folder (Outlook mail, Calendar, Contacts, Tasks, Notes, In-Place Archive) as a PST file. '
        + 'If the PST is already prepared, returns its download URL. Otherwise it starts server-side generation '
        + '(a pstrestore job) and returns ready=false — call the tool again later; Keepit also emails the link when done.',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
            device: {
                type: 'string',
                description: 'GUID of the connector the mailbox belongs to'
            },
            item: {
                type: 'object',
                additionalProperties: true,
                description:
                    'The mailbox folder container to export, passed through verbatim from a single '
                    + 'search_snapshot_data result — the whole item object, with every field it carries. '
                    + 'Do not edit, trim or invent it: its udt decides PST eligibility and its content carries the /download/ url.'
            },
            snaptime: {
                type: 'string',
                format: 'date-time',
                description: 'Snapshot to export from. Defaults to the connector\'s latest snapshot.'
            }
        },
        required: ['device', 'item']
    },
    outputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['ready'],
        properties: {
            ready: {
                type: 'boolean',
                description: 'True when the PST file exists and downloadUrl is returned; false when generation was just started'
            },
            downloadUrl: {
                type: 'string',
                description: 'Download URL for the PST file (present only when ready)'
            }
        }
    }
} as const satisfies AnnotatedTool;

export const DOWNLOAD_TOOLS_REQUIRED_ACL: IToolRequiredAcl = {
    get_download_item_url: [{
        name: 'DownFile',
        options: ['get']
    }],
    get_download_zip_url: [{
        name: 'DownFile',
        options: ['post']
    }],
    get_download_pst_url: [{
        name: 'DownFile',
        options: ['get']
    }]
};

export const DOWNLOAD_TOOLS_DEFINITIONS = [
    GET_DOWNLOAD_ITEM_URL_TOOL,
    GET_DOWNLOAD_ZIP_URL_TOOL,
    GET_DOWNLOAD_PST_URL_TOOL
];
