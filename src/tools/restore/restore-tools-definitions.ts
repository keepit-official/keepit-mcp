import type { IToolRequiredAcl } from '../../helpers/acl.helper.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { READ_ONLY_TOOL_ANNOTATIONS, JOB_CREATING_TOOL_ANNOTATIONS, TENANT_MUTATING_TOOL_ANNOTATIONS, type AnnotatedTool } from '../tool-annotations.js';
import {
    ENTRA_GROUP_SCOPE_NOTE,
    ENTRA_USER_SCOPE_NOTE,
    FOLDER_RESTORE_MODES,
    MS_VERSIONS_RESTORE_MODES,
    SF_RESTORE_METHODS,
    VERSIONS_MODE_KEYS
} from './restore.constants.js';

/**
 * The item shape both tools take. It is exactly what `search_snapshot_data` returns, so
 * the model should pass entries through unmodified rather than reconstructing them.
 */
const RESTORE_ITEMS_INPUT = {
    type: 'array',
    description:
        'Items to act on, passed through verbatim from a search_snapshot_data result. '
        + 'Do not edit or invent these — paths are re-derived from each item id.',
    items: {
        type: 'object',
        required: ['id', 'name', 'meta', 'content'],
        additionalProperties: true,
        properties: {
            id: {
                type: 'string',
                description: 'Unique item id from search_snapshot_data. Encodes the connector guid and the item path.'
            },
            name: {
                type: 'string',
                description: 'The item name as stored in the snapshot (the "name" field of the search result).'
            },
            content: {
                type: 'object',
                additionalProperties: true,
                properties: {
                    _type: {
                        type: 'string',
                        description: '"folder" for folders; absent or another value for files.'
                    }
                }
            },
            meta: {
                type: 'object',
                additionalProperties: true,
                description: 'The item\'s meta node from the search result, unmodified.',
                properties: {
                    udt: {
                        type: 'string',
                        description: 'Item type identifier — decides whether the item is restorable at all.'
                    }
                }
            },
            deleted: {
                type: 'boolean',
                description: 'True when the item was deleted on the vendor side. Each deleted item restores from the '
                    + 'snapshot just before its own deletion; items deleted at different times land in different restore jobs.'
            },
            updated: {
                type: 'string',
                description: 'ISO 8601 time of the snapshot in which the item last changed. Required for deleted items.'
            }
        }
    }
} as const;

const CHECK_RESTORE_AVAILABILITY_TOOL = {
    name: 'check_restore_availability',
    title: 'Check restore availability',
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    description:
        'Check whether backed-up items can be restored, and whether a restore covering them is already running. '
        + 'Read-only — schedules nothing. Call this before restore_snapshot_items and drop any item it reports as not restorable.',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
            device: {
                type: 'string',
                description: 'GUID of the connector the items belong to'
            },
            items: RESTORE_ITEMS_INPUT,
            checkActiveJobs: {
                type: 'boolean',
                description: 'Also look for a running restore job covering these paths. Costs two extra requests.',
                default: true
            }
        },
        required: ['device', 'items']
    },
    outputSchema: {
        type: 'object',
        additionalProperties: true,
        required: ['connector', 'items', 'restorableCount', 'canRestoreSelection'],
        properties: {
            connector: {
                type: 'object',
                required: ['guid', 'name', 'type'],
                properties: {
                    guid: { type: 'string', description: 'Connector GUID' },
                    name: { type: 'string', description: 'Connector display name' },
                    type: { type: 'string', description: 'Connector type, e.g. o365-admin' }
                }
            },
            items: {
                type: 'array',
                description: 'One verdict per submitted item, in the same order',
                items: {
                    type: 'object',
                    required: ['id', 'restorable'],
                    properties: {
                        id: { type: 'string', description: 'The submitted item id' },
                        restorable: { type: 'boolean', description: 'Whether this item may be restored' },
                        reason: { type: 'string', description: 'Why the item cannot be restored' }
                    }
                }
            },
            restorableCount: {
                type: 'integer',
                description: 'How many of the submitted items are restorable'
            },
            canRestoreSelection: {
                type: 'boolean',
                description: 'True when every submitted item is restorable and the selection as a whole is allowed'
            },
            selectionBlocker: {
                type: 'string',
                description: 'Why this combination of items cannot be restored together, even though the items are individually restorable'
            },
            activeRestoreJob: {
                type: 'object',
                description: 'A restore job already running over one of these paths',
                properties: {
                    guid: { type: 'string', description: 'Job GUID' },
                    description: { type: 'string', description: 'Job description' },
                    started: { type: 'string', description: 'When the job started or was scheduled (ISO 8601)' }
                }
            }
        }
    }
} as const satisfies AnnotatedTool;

const RESTORE_SNAPSHOT_ITEMS_TOOL = {
    name: 'restore_snapshot_items',
    title: 'Restore snapshot items',
    annotations: TENANT_MUTATING_TOOL_ANNOTATIONS,
    description:
        'Restore backed-up files, folders or records back to the source system by scheduling a selective restore job. '
        + 'This WRITES to the customer\'s production system and cannot be undone — confirm the exact items with the user first, '
        + 'and call check_restore_availability beforehand. All items must come from one connector. '
        + 'Live items restore in place from the latest snapshot (imported/migrated snapshots included) or the given snaptime; '
        + 'each deleted item restores from the snapshot just before its own deletion, so a selection may span several snapshots — '
        + 'it is then split into one restore job per snapshot (deleted items CAN be mixed with live ones and each other). '
        + 'A Salesforce selection consisting entirely of SObject records is restored as records — see sfRestoreMethod and sfSafeRestore. '
        + 'A very large selection (e.g. a version restore that expands into hundreds of paths) may also be split to keep each job '
        + 'within backend size limits. Whenever more than one job is scheduled the result returns a "jobs" array (each row carrying '
        + 'its own jobId and snapshot) instead of a single top-level jobId.',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
            device: {
                type: 'string',
                description: 'GUID of the connector to restore into'
            },
            items: RESTORE_ITEMS_INPUT,
            snaptime: {
                type: 'string',
                format: 'date-time',
                description: 'ISO 8601 timestamp of the snapshot to restore from. Defaults to the connector\'s latest snapshot.'
                    + 'Must be a timestamp that really is a snapshot — pass one from get_snapshot_range or get_latest_snapshot. A time that falls between two snapshots is refused rather than rounded, since rounding would act on a newer state than asked for.'
            },
            comment: {
                type: 'string',
                description: 'Free-text note stored on the restore job, e.g. the ticket it was raised for'
            },
            restoreToFolder: {
                type: 'boolean',
                description: 'Restore into a separate folder instead of overwriting the original location (Method: ToFolder vs InPlace).',
                default: false
            },
            folderRestoreMode: {
                type: 'string',
                enum: [...FOLDER_RESTORE_MODES],
                description: 'How folder contents are merged. DeltaAppend (default) adds what is missing.'
            },
            restoreVersion: {
                type: 'string',
                enum: [...MS_VERSIONS_RESTORE_MODES],
                description: 'OneDrive/SharePoint item-version handling. Use with versionsModeKey. File items are automatically expanded with their version nodes.'
            },
            versionsModeKey: {
                type: 'string',
                enum: [...VERSIONS_MODE_KEYS],
                description: 'Which rule the restoreVersion mode applies to.',
                default: 'OneDriveRestoreMode'
            },
            restoreSPVersions: {
                type: 'string',
                enum: [...MS_VERSIONS_RESTORE_MODES],
                description: 'SharePoint file-version restore. Replaces the normal path expansion — only for SharePoint file versions.'
            },
            restoreRelated: {
                type: 'boolean',
                description: 'Dynamics 365 records only: true also restores related records, false restores just the selected record. Omit for other connectors.'
            },
            includeDrivePermissions: {
                type: 'boolean',
                description: 'Google Workspace Drive items only: restore sharing permissions along with the items. Omit for other connectors.'
            },
            zendeskTicketTags: {
                type: 'array',
                items: { type: 'string' },
                description: 'Zendesk ticket restore only: tags to include on the restored tickets. Omit or leave empty to restore without tags.'
            },
            restoreLocalTermStore: {
                type: 'boolean',
                description: 'SharePoint site in-place restore only: also restore the site-collection (local) term store.'
            },
            azureRestoreRelatedItems: {
                type: 'boolean',
                description: 'Entra ID (azure-ad) multistep items only (groups, roles, units, service principals, policies): also restore items related to the selection. Omit for other connectors.'
            },
            azureOverwriteExistingItems: {
                type: 'boolean',
                description: 'Entra ID only, with azureRestoreRelatedItems=true: overwrite existing related items instead of only creating missing ones. Omit for other connectors.'
            },
            sfRestoreMethod: {
                type: 'string',
                enum: [...SF_RESTORE_METHODS],
                description: 'Salesforce record restores only (every selected item is an SObject record): how related records are handled. records-only restores just the selected records; records-relink relinks existing children; records-relink-recreate also recreates missing related records; full-restore restores all related records. Omit for other connectors.'
            },
            sfSafeRestore: {
                type: 'boolean',
                description: 'Salesforce only: safe restore — keep org automations (triggers, flows, workflow rules) disabled while the restore job runs. Omit for other connectors.'
            },
            deNestSelection: {
                type: 'boolean',
                description: 'Drop items that sit inside another selected item. Only use for a selection gathered by recursive search.',
                default: false
            }
        },
        required: ['device', 'items']
    },
    outputSchema: {
        type: 'object',
        additionalProperties: true,
        required: ['itemCount', 'paths'],
        properties: {
            jobId: {
                type: 'string',
                description: 'GUID of the scheduled restore job — follow progress with get_active_jobs and, once it '
                    + 'finishes, pass it to check_restore_outcome to verify what was actually restored. '
                    + 'Present when the selection produced a single job; when it was split, use "jobs" instead.'
            },
            jobs: {
                type: 'array',
                description: 'Present only when the selection produced several restore jobs — one per snapshot the items '
                    + 'were last seen in, large path lists further split by size. One entry per job; track every id with '
                    + 'get_active_jobs and verify each with check_restore_outcome.',
                items: {
                    type: 'object',
                    required: ['jobId', 'pathCount', 'snapshotId', 'snapshotTimestamp'],
                    properties: {
                        jobId: { type: 'string', description: 'GUID of this restore job' },
                        pathCount: { type: 'integer', description: 'How many paths this job restores' },
                        snapshotId: { type: 'string', description: 'Snapshot this job reads from' },
                        snapshotTimestamp: { type: 'string', description: 'When that snapshot was taken (ISO 8601)' }
                    }
                }
            },
            jobCount: {
                type: 'integer',
                description: 'How many restore jobs were scheduled — present only when the selection was split.'
            },
            connector: {
                type: 'object',
                required: ['guid', 'name', 'type'],
                properties: {
                    guid: { type: 'string', description: 'Connector GUID' },
                    name: { type: 'string', description: 'Connector display name' },
                    type: { type: 'string', description: 'Connector type' }
                }
            },
            snapshotId: {
                type: 'string',
                description: 'Id of the snapshot the data is read from. Present while every job reads one snapshot; '
                    + 'a multi-snapshot result carries the snapshot per "jobs" row instead.'
            },
            snapshotTimestamp: {
                type: 'string',
                description: 'When that snapshot was taken (ISO 8601). Present under the same condition as snapshotId.'
            },
            restoreMethod: {
                type: 'string',
                description: 'InPlace or ToFolder'
            },
            itemCount: {
                type: 'integer',
                description: 'How many selected items were restored'
            },
            paths: {
                type: 'array',
                description: 'The exact container paths sent to the backend — one item can expand to several',
                items: { type: 'string' }
            }
        }
    }
} as const satisfies AnnotatedTool;

/**
 * `CCScheduleSRestore` is the EACL entry the web app checks before showing the browsing
 * restore action (`selectGetAclPermission(state, 'CCScheduleSRestore', ['post'])`).
 *
 * NOTE: the web UI additionally requires the `ItemRestoreCapability` capability token,
 * which this server has no machinery to read. These tools are therefore gated slightly
 * more loosely than the UI.
 */
const ANALYZE_SF_RELATED_RECORDS_TOOL = {
    name: 'analyze_sf_related_records',
    title: 'Analyze Salesforce related records',
    annotations: JOB_CREATING_TOOL_ANNOTATIONS,
    description:
        'Pre-restore analysis for Salesforce record restores: counts how many records (per SObject) a restore of the '
        + 'selected records would add, including related records. Read-only for the org — it schedules a server-side '
        + 'analyse job and reads its statistics. Use before restore_snapshot_items with sfRestoreMethod records-relink-recreate '
        + 'or full-restore to show the user the impact.',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
            device: {
                type: 'string',
                description: 'GUID of the Salesforce connector'
            },
            items: RESTORE_ITEMS_INPUT,
            snaptime: {
                type: 'string',
                format: 'date-time',
                description: 'Snapshot to analyze against. Defaults to the connector\'s latest snapshot.'
                    + 'Must be a timestamp that really is a snapshot — pass one from get_snapshot_range or get_latest_snapshot. A time that falls between two snapshots is refused rather than rounded, since rounding would act on a newer state than asked for.'
            },
            restoreRelated: {
                type: 'boolean',
                description: 'Count related records too (matches sfRestoreMethod full-restore / records-relink-recreate).',
                default: true
            },
            maxWaitSeconds: {
                type: 'integer',
                description: 'How long to wait for the analysis before returning partial counts.',
                default: 30
            }
        },
        required: ['device', 'items']
    },
    outputSchema: {
        type: 'object',
        additionalProperties: true,
        required: ['jobId', 'completed', 'records', 'totalRecords'],
        properties: {
            jobId: { type: 'string', description: 'GUID of the analyse job' },
            completed: {
                type: 'boolean',
                description: 'False when the analysis was still running at the wait limit — counts are partial'
            },
            records: {
                type: 'array',
                description: 'Per-SObject counts of records the restore would add',
                items: {
                    type: 'object',
                    required: ['name', 'count'],
                    properties: {
                        name: { type: 'string', description: 'SObject API name' },
                        count: { type: 'integer', description: 'Records that would be added' },
                        size: { type: 'integer', description: 'Estimated size in bytes' }
                    }
                }
            },
            totalRecords: { type: 'integer', description: 'Sum of all per-SObject counts' },
            totalRecordsSize: { type: 'integer', description: 'Total estimated record size in bytes' },
            attachmentsAndDocumentsSize: { type: 'integer', description: 'Estimated size of documents, attachments and rich-text files in bytes' },
            analyseError: { type: 'string', description: 'Error reported by the analysis backend, when any' }
        }
    }
} as const satisfies AnnotatedTool;

const SEARCH_SF_FILE_OWNERS_TOOL = {
    name: 'search_sf_file_owners',
    title: 'Search Salesforce file owners',
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    description:
        'List or search Salesforce org users that can be set as the owner of files restored with restore_sf_files. '
        + 'Read-only. Results are paginated — pass nextPageToken from a previous result to fetch the next page.',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
            device: {
                type: 'string',
                description: 'GUID of the Salesforce connector'
            },
            searchString: {
                type: 'string',
                description: 'Substring to match against user names. Omit to list from the top.'
            },
            nextPageToken: {
                type: 'string',
                description: 'Continuation token from a previous result to fetch the next page.'
            }
        },
        required: ['device']
    },
    outputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['users'],
        properties: {
            users: {
                type: 'array',
                description: 'Salesforce users; Id is what restore_sf_files takes as ownerId',
                items: {
                    type: 'object',
                    required: ['Id', 'Name'],
                    properties: {
                        Id: { type: 'string', description: '18-char Salesforce User id' },
                        Name: { type: 'string', description: 'Display name' },
                        Email: { type: 'string', description: 'Email address' }
                    }
                }
            },
            nextPageToken: {
                type: 'string',
                description: 'Present when more pages exist — pass it back to continue'
            }
        }
    }
} as const satisfies AnnotatedTool;

const RESTORE_SF_FILES_TOOL = {
    name: 'restore_sf_files',
    title: 'Restore Salesforce files',
    annotations: TENANT_MUTATING_TOOL_ANNOTATIONS,
    description:
        'Restore Salesforce files (ContentDocuments) by scheduling a selective restore job. '
        + 'This WRITES to the customer\'s Salesforce org and cannot be undone — confirm the exact files with the user first. '
        + 'Every item must be a Salesforce file from search_snapshot_data (other Salesforce items go through restore_snapshot_items). '
        + 'Optionally assign a new owner (search_sf_file_owners) and link the restored files to records.',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
            device: {
                type: 'string',
                description: 'GUID of the Salesforce connector to restore into'
            },
            items: RESTORE_ITEMS_INPUT,
            snaptime: {
                type: 'string',
                format: 'date-time',
                description: 'ISO 8601 timestamp of the snapshot to restore from. Defaults to the connector\'s latest snapshot.'
                    + 'Must be a timestamp that really is a snapshot — pass one from get_snapshot_range or get_latest_snapshot. A time that falls between two snapshots is refused rather than rounded, since rounding would act on a newer state than asked for.'
            },
            comment: {
                type: 'string',
                description: 'Free-text note stored on the restore job, e.g. the ticket it was raised for'
            },
            howToHandleExisting: {
                type: 'string',
                enum: ['create', 'update'],
                description: 'When the file still exists in the org: create a new file, or update the existing one. Omit to use the backend default (the web app\'s simple mode omits it too).'
            },
            ownerId: {
                type: 'string',
                description: '18-char Salesforce User id (from search_sf_file_owners) to own the restored files. Omit to keep the original owner.'
            },
            linkToRecords: {
                type: 'array',
                description: 'Records to link the restored files to, grouped per SObject.',
                items: {
                    type: 'object',
                    required: ['name', 'recordIds'],
                    additionalProperties: false,
                    properties: {
                        name: { type: 'string', description: 'SObject API name, e.g. Account' },
                        recordIds: {
                            type: 'array',
                            items: { type: 'string' },
                            description: 'Salesforce record ids of that SObject'
                        }
                    }
                }
            }
        },
        required: ['device', 'items']
    },
    outputSchema: {
        type: 'object',
        additionalProperties: true,
        required: ['jobId', 'snapshotId', 'fileCount'],
        properties: {
            jobId: {
                type: 'string',
                description: 'GUID of the scheduled restore job — pass it to check_restore_outcome once it finishes to verify what was restored'
            },
            connector: {
                type: 'object',
                required: ['guid', 'name', 'type'],
                properties: {
                    guid: { type: 'string', description: 'Connector GUID' },
                    name: { type: 'string', description: 'Connector display name' },
                    type: { type: 'string', description: 'Connector type' }
                }
            },
            snapshotId: { type: 'string', description: 'Id of the snapshot the data is read from' },
            snapshotTimestamp: { type: 'string', description: 'When that snapshot was taken (ISO 8601)' },
            fileCount: { type: 'integer', description: 'How many files were scheduled for restore' },
            fileIds: {
                type: 'array',
                items: { type: 'string' },
                description: 'The Salesforce ContentDocument ids sent to the backend'
            }
        }
    }
} as const satisfies AnnotatedTool;

/**
 * Both Entra tools answer with the same shape: the resolved objects, the jobs they were
 * grouped into, and one sentence per object that could not be resolved.
 */
const ENTRA_RESTORE_OUTPUT_SCHEMA: Tool['outputSchema'] = {
    type: 'object',
    additionalProperties: true,
    required: ['connector', 'kind', 'mode', 'dryRun', 'objects', 'objectCount'],
    properties: {
        connector: {
            type: 'object',
            required: ['guid', 'name', 'type'],
            properties: {
                guid: { type: 'string', description: 'Connector GUID' },
                name: { type: 'string', description: 'Connector display name' },
                type: { type: 'string', description: 'Connector type — always azure-ad here' }
            }
        },
        kind: { type: 'string', enum: ['user', 'group'], description: 'Which kind of directory object was restored' },
        mode: { type: 'string', enum: ['named', 'discovery'], description: 'Which mode ran' },
        dryRun: { type: 'boolean', description: 'True when nothing was scheduled' },
        snapshotTimestamp: { type: 'string', description: 'The snapshot the directory was read from (ISO 8601)' },
        deletedObjectsFound: {
            type: 'integer',
            description: 'Discovery only: how many deleted objects exist, before the window was applied'
        },
        objects: {
            type: 'array',
            description: 'One row per object that resolved to restorable data',
            items: {
                type: 'object',
                required: ['input', 'objectId', 'path', 'snapshotId'],
                additionalProperties: true,
                properties: {
                    input: { type: 'string', description: 'The reference this row answers, as submitted' },
                    objectId: { type: 'string', description: 'Entra object id — pass this to disambiguate a name' },
                    identity: {
                        type: 'string',
                        description: 'The indexed identity as recorded in the backup: a user\'s UPN, a group\'s mail address'
                    },
                    displayName: { type: 'string', description: 'Display name as recorded in the backup' },
                    groupType: { type: 'string', description: 'Groups only: Microsoft365 or Security' },
                    wasDeleted: {
                        type: 'boolean',
                        description: 'True when the object was deleted from the directory — the case the caveat is about'
                    },
                    path: { type: 'string', description: 'The directory path restored for this object' },
                    snapshotId: { type: 'string', description: 'Snapshot the object is read from' },
                    snapshotTimestamp: { type: 'string', description: 'When that snapshot was taken (ISO 8601)' },
                    relatedItems: {
                        type: 'object',
                        description:
                            'Groups only, on a dry run with includeRelatedItems: what that option would touch. '
                            + 'hybridMembers are synced from on-premises AD and cannot be recreated by a restore.',
                        properties: {
                            members: { type: 'integer' },
                            owners: { type: 'integer' },
                            memberships: { type: 'integer' },
                            hybridMembers: { type: 'integer' }
                        }
                    }
                }
            }
        },
        objectCount: { type: 'integer', description: 'How many objects resolved' },
        jobCount: { type: 'integer', description: 'How many jobs were scheduled, or would be' },
        jobs: {
            type: 'array',
            description: 'The scheduled jobs, one per snapshot. Empty on a dry run.',
            items: {
                type: 'object',
                required: ['jobId', 'snapshotId'],
                properties: {
                    jobId: { type: 'string', description: 'Job GUID — pass to check_restore_outcome when it finishes' },
                    snapshotId: { type: 'string', description: 'Snapshot this job reads from' },
                    snapshotTimestamp: { type: 'string', description: 'When that snapshot was taken (ISO 8601)' },
                    paths: { type: 'array', items: { type: 'string' }, description: 'Container paths sent to the backend' }
                }
            }
        },
        problems: {
            type: 'array',
            items: { type: 'string' },
            description:
                'One sentence per object that did not resolve: an ambiguous name with the object ids to retry with, '
                + 'an object not in the directory, or one deleted before the earliest retained snapshot and '
                + 'therefore not restorable from backup at all.'
        }
    }
};

/**
 * Entra ID user-object restore. Sits above `restore_snapshot_items`: it takes the
 * addresses a customer actually uses, resolves each to the snapshot the account was last
 * alive in, and schedules one job per snapshot.
 *
 * The scope note is deliberate and load-bearing — see `ENTRA_USER_SCOPE_NOTE`. An
 * assistant that reads "restore the user" as "restore the user and their mail" would
 * cascade two production restores from one request.
 */
const RESTORE_ENTRA_USER_TOOL = {
    name: 'restore_entra_user',
    title: 'Restore Entra ID user',
    annotations: TENANT_MUTATING_TOOL_ANNOTATIONS,
    description:
        'Restore Entra ID (Azure AD) USER OBJECTS from backup — named accounts by UPN, or every deleted account '
        + 'found in the directory. Runs against an azure-ad connector. '
        + ENTRA_USER_SCOPE_NOTE + ' '
        + 'This WRITES to the customer\'s production directory and cannot be undone: confirm the exact accounts with '
        + 'the user first, and start with dryRun true to see what would be restored. '
        + 'Two modes. Named: pass users (UPNs, display names, or Entra object ids) — each is restored from the '
        + 'snapshot it was last seen in, so accounts deleted at different times produce several jobs. '
        + 'Discovery: pass deletedOnly true with no users to list every deleted user object, optionally narrowed '
        + 'with deletedFrom/deletedTo; discovery defaults to a dry run and needs dryRun false to actually restore. '
        + 'After a real restore, report the soft-restore-versus-recreate caveat the result carries: recreated '
        + 'accounts get a new object id and cannot sign in until an admin resets the password. '
        + 'Entra policies, authentication methods and registration campaigns are NOT restorable here — those stay '
        + 'in the web app\'s multistep Azure wizard. Group objects are not covered either.',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
            connector: {
                type: 'string',
                description:
                    'The Entra ID connector: its GUID, or its full or partial name. Omit only when the account has '
                    + 'exactly one azure-ad connector. Passing the Microsoft 365 (o365-admin) connector is rejected — '
                    + 'that one holds the user\'s content, not the directory object.'
            },
            users: {
                type: 'array',
                items: { type: 'string' },
                description:
                    'Accounts to restore: UPNs (john@contoso.com), display names, or Entra object ids. An object id '
                    + 'is what to retry with when a name is reported as matching several directory objects. '
                    + 'Omit entirely, with deletedOnly true, to discover deleted accounts instead.'
            },
            deletedOnly: {
                type: 'boolean',
                description:
                    'Restrict to accounts that are deleted in the directory. Together with users, a live account is '
                    + 'refused rather than restored; without users, this selects discovery mode.'
            },
            dryRun: {
                type: 'boolean',
                description:
                    'Resolve everything and report what would happen, scheduling nothing. Defaults to true in '
                    + 'discovery mode and false when users are named.'
            },
            snaptime: {
                type: 'string',
                format: 'date-time',
                description: 'Snapshot to resolve the directory against. Defaults to the connector\'s latest.'
            },
            deletedFrom: {
                type: 'string',
                format: 'date-time',
                description: 'Discovery only: ignore accounts whose deletion was recorded before this time.'
            },
            deletedTo: {
                type: 'string',
                format: 'date-time',
                description: 'Discovery only: ignore accounts whose deletion was recorded after this time.'
            },
            comment: {
                type: 'string',
                description: 'Free-text note stored on the restore job, e.g. the ticket it was raised for'
            }
        }
    },
    outputSchema: ENTRA_RESTORE_OUTPUT_SCHEMA
} as const satisfies AnnotatedTool;

/**
 * Entra ID group-object restore. Same engine as the user tool; the difference is that a
 * group has related items — members, owners, memberships — which the web app's wizard
 * offers as one "include related items" choice, and which this tool counts in a dry run
 * so the blast radius is visible before anyone agrees to it.
 */
const RESTORE_ENTRA_GROUP_TOOL = {
    name: 'restore_entra_group',
    title: 'Restore Entra ID group',
    annotations: TENANT_MUTATING_TOOL_ANNOTATIONS,
    description:
        'Restore Entra ID (Azure AD) GROUP OBJECTS from backup — named groups, or every deleted group found in the '
        + 'directory. Covers both security and Microsoft 365 groups. Runs against an azure-ad connector. '
        + ENTRA_GROUP_SCOPE_NOTE + ' '
        + 'This WRITES to the customer\'s production directory and cannot be undone: confirm the exact groups with '
        + 'the user first, and start with dryRun true. '
        + 'Two modes. Named: pass groups (display names, mail addresses, or Entra object ids) — each is restored '
        + 'from the snapshot it was last seen in, so groups deleted at different times produce several jobs. '
        + 'Discovery: pass deletedOnly true with no groups to list every deleted group, optionally narrowed with '
        + 'deletedFrom/deletedTo; discovery defaults to a dry run and needs dryRun false to actually restore. '
        + 'includeRelatedItems also restores members, owners and memberships — a dry run with it set reports how '
        + 'many of each, including how many members are synced from on-premises AD and therefore cannot be '
        + 'recreated. After a real restore, report that restored groups get a new object id, so restoring the same '
        + 'group twice from one snapshot can create duplicates. '
        + 'Entra policies, authentication methods and registration campaigns are NOT restorable here — those stay '
        + 'in the web app\'s multistep Azure wizard.',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
            connector: {
                type: 'string',
                description:
                    'The Entra ID connector: its GUID, or its full or partial name. Omit only when the account has '
                    + 'exactly one azure-ad connector. Passing the Microsoft 365 (o365-admin) connector is rejected.'
            },
            groups: {
                type: 'array',
                items: { type: 'string' },
                description:
                    'Groups to restore: display names, mail addresses, or Entra object ids. An object id is what to '
                    + 'retry with when a name matches several directory objects. Omit entirely, with deletedOnly '
                    + 'true, to discover deleted groups instead.'
            },
            deletedOnly: {
                type: 'boolean',
                description:
                    'Restrict to groups deleted from the directory. With groups, a live group is refused rather '
                    + 'than restored; without groups, this selects discovery mode.'
            },
            includeRelatedItems: {
                type: 'boolean',
                description:
                    'Also restore the group\'s members, owners and memberships. Omit to restore the group object '
                    + 'alone. Run a dry run with this set first — it reports how many objects that would touch.'
            },
            overwriteExistingItems: {
                type: 'boolean',
                description:
                    'With includeRelatedItems: overwrite related objects that still exist, instead of only creating '
                    + 'the missing ones. Rejected on its own.'
            },
            dryRun: {
                type: 'boolean',
                description:
                    'Resolve everything and report what would happen, scheduling nothing. Defaults to true in '
                    + 'discovery mode and false when groups are named.'
            },
            snaptime: {
                type: 'string',
                format: 'date-time',
                description: 'Snapshot to resolve the directory against. Defaults to the connector\'s latest.'
            },
            deletedFrom: {
                type: 'string',
                format: 'date-time',
                description: 'Discovery only: ignore groups whose deletion was recorded before this time.'
            },
            deletedTo: {
                type: 'string',
                format: 'date-time',
                description: 'Discovery only: ignore groups whose deletion was recorded after this time.'
            },
            comment: {
                type: 'string',
                description: 'Free-text note stored on the restore job, e.g. the ticket it was raised for'
            }
        }
    },
    outputSchema: ENTRA_RESTORE_OUTPUT_SCHEMA
} as const satisfies AnnotatedTool;

/**
 * SharePoint restores addressed by URL/name. Both share an output shape with the Entra
 * tools' philosophy: the resolved objects, the jobs they were grouped into, and one
 * sentence per reference that could not be resolved.
 */
const SP_RESTORE_OUTPUT_SCHEMA: Tool['outputSchema'] = {
    type: 'object',
    additionalProperties: true,
    required: ['connector', 'kind', 'dryRun', 'objects', 'objectCount'],
    properties: {
        connector: {
            type: 'object',
            required: ['guid', 'name', 'type'],
            properties: {
                guid: { type: 'string', description: 'Connector GUID' },
                name: { type: 'string', description: 'Connector display name' },
                type: { type: 'string', description: 'Connector type — always o365-admin here' }
            }
        },
        kind: { type: 'string', enum: ['site', 'item'], description: 'What was restored' },
        dryRun: { type: 'boolean', description: 'True when nothing was scheduled' },
        snapshotTimestamp: { type: 'string', description: 'The snapshot resolution was made against (ISO 8601)' },
        objects: {
            type: 'array',
            description: 'One row per reference that resolved to restorable data',
            items: {
                type: 'object',
                required: ['input', 'name', 'path', 'snapshotId'],
                additionalProperties: true,
                properties: {
                    input: { type: 'string', description: 'The reference this row answers, as submitted' },
                    name: { type: 'string', description: 'The node\'s raw name — a site\'s URL, a file\'s name' },
                    title: { type: 'string', description: 'Display title, when it differs from the name' },
                    siteUrl: { type: 'string', description: 'Sites only: the site URL as recorded in the backup' },
                    path: {
                        type: 'string',
                        description: 'The exact masked backup path that is (or would be) restored — also the unambiguous retry handle'
                    },
                    humanPath: { type: 'string', description: 'The same path with the masking undone, for reading' },
                    wasDeleted: {
                        type: 'boolean',
                        description: 'True when the object is deleted on the vendor side and restores from before its deletion'
                    },
                    snapshotId: { type: 'string', description: 'Snapshot the object is read from' },
                    snapshotTimestamp: { type: 'string', description: 'When that snapshot was taken (ISO 8601)' }
                }
            }
        },
        objectCount: { type: 'integer', description: 'How many references resolved' },
        jobCount: { type: 'integer', description: 'How many jobs were scheduled, or would be' },
        jobs: {
            type: 'array',
            description: 'The scheduled jobs, one per snapshot. Empty on a dry run.',
            items: {
                type: 'object',
                required: ['jobId', 'snapshotId'],
                properties: {
                    jobId: { type: 'string', description: 'Job GUID — pass to check_restore_outcome when it finishes' },
                    snapshotId: { type: 'string', description: 'Snapshot this job reads from' },
                    snapshotTimestamp: { type: 'string', description: 'When that snapshot was taken (ISO 8601)' },
                    paths: { type: 'array', items: { type: 'string' }, description: 'Container paths sent to the backend' }
                }
            }
        },
        problems: {
            type: 'array',
            items: { type: 'string' },
            description:
                'One sentence per reference that did not resolve — an ambiguous reference lists every candidate '
                + 'with its exact backup path to retry with; nothing is ever guessed.'
        }
    }
};

const SP_CONNECTOR_INPUT = {
    type: 'string',
    description:
        'The Microsoft 365 connector: its GUID, or its full or partial name. Omit only when the account has '
        + 'exactly one o365-admin connector — with several, the tool lists them rather than guessing.'
};

const SP_SNAPTIME_INPUT = {
    type: 'string',
    format: 'date-time',
    description:
        'Restore from this exact snapshot (must match one from get_snapshot_range; anything else is refused). '
        + 'Omit to restore each object from the snapshot nearest its own last-updated time — for a deleted '
        + 'object, the snapshot from just before it was deleted.'
};

const SP_DRYRUN_INPUT = {
    type: 'boolean',
    description:
        'Resolve everything and preview the exact restore paths and snapshots without scheduling anything. '
        + 'RECOMMENDED: call with dryRun true first, show the user what resolved, then repeat with dryRun false.'
};

const RESTORE_SHAREPOINT_SITE_TOOL = {
    name: 'restore_sharepoint_site',
    title: 'Restore M365 SharePoint Online site',
    annotations: TENANT_MUTATING_TOOL_ANNOTATIONS,
    description:
        'Restore whole SharePoint sites in place, addressed by site URL or display title — several sites in one '
        + 'call, deleted sites included. Runs against a Microsoft 365 (o365-admin) connector. '
        + 'This WRITES to the customer\'s production tenant and cannot be undone: confirm the exact sites with the '
        + 'user first, and ALWAYS start with dryRun true to preview the resolved paths and snapshots. '
        + 'An ambiguous reference is never guessed — the candidates are listed, each with an exact backup path to '
        + 'retry with. The restore path is taken verbatim from the backup index, and the job uses the same rules as '
        + 'restore_snapshot_items (DeltaAppend, conflict mode Restore, in place). '
        + 'For part of a site (a library, folder or file), use restore_sharepoint_item or restore_snapshot_items.',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
            connector: SP_CONNECTOR_INPUT,
            sites: {
                type: 'array',
                minItems: 1,
                items: { type: 'string' },
                description:
                    'The sites to restore: full site URLs (https://tenant.sharepoint.com/sites/x), display titles, '
                    + 'or the exact backup paths a previous call reported. All restored whole, in place.'
            },
            snaptime: SP_SNAPTIME_INPUT,
            dryRun: SP_DRYRUN_INPUT,
            restoreLocalTermStore: {
                type: 'boolean',
                description: 'Also restore the site-collection (local) term store along with each site.'
            },
            comment: {
                type: 'string',
                description: 'Free-text note stored on the restore job, e.g. the ticket it was raised for'
            }
        },
        required: ['sites']
    },
    outputSchema: SP_RESTORE_OUTPUT_SCHEMA
} as const satisfies AnnotatedTool;

const RESTORE_SHAREPOINT_ITEM_TOOL = {
    name: 'restore_sharepoint_item',
    title: 'Restore M365 SharePoint Online item',
    annotations: TENANT_MUTATING_TOOL_ANNOTATIONS,
    description:
        'Restore individual SharePoint files or items in place, addressed by file name or item URL — several in one '
        + 'call, deleted items included. Runs against a Microsoft 365 (o365-admin) connector. '
        + 'This WRITES to the customer\'s production tenant and cannot be undone: confirm the exact items with the '
        + 'user first, and ALWAYS start with dryRun true to preview the resolved paths and snapshots. '
        + 'Pass site to scope name lookups to one site (recommended — the same file name can exist in many sites); '
        + 'a full item URL scopes itself. A name matching several items is never guessed: the candidates are '
        + 'listed, each with an exact backup path to retry with. '
        + 'For a whole site use restore_sharepoint_site; for complex selections use search_snapshot_data with '
        + 'restore_snapshot_items.',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
            connector: SP_CONNECTOR_INPUT,
            site: {
                type: 'string',
                description:
                    'Scope name lookups to this site — its URL, display title, or backup path. Strongly recommended '
                    + 'when items are plain names.'
            },
            items: {
                type: 'array',
                minItems: 1,
                items: { type: 'string' },
                description:
                    'The files/items to restore: exact file names (Budget.xlsx), full item URLs '
                    + '(https://tenant.sharepoint.com/sites/x/Shared Documents/Budget.xlsx), or the exact backup '
                    + 'paths a previous call reported.'
            },
            snaptime: SP_SNAPTIME_INPUT,
            dryRun: SP_DRYRUN_INPUT,
            comment: {
                type: 'string',
                description: 'Free-text note stored on the restore job, e.g. the ticket it was raised for'
            }
        },
        required: ['items']
    },
    outputSchema: SP_RESTORE_OUTPUT_SCHEMA
} as const satisfies AnnotatedTool;

/*
 * ---------------------------------------------------------------------------
 * Filtered Microsoft 365 restores (adopted from KART): search and restore in one call,
 * per user account. Warnings-not-errors for missing users and zero matches; refusal only
 * for unbounded sweeps.
 */
const M365_FILTERED_OUTPUT_SCHEMA: Tool['outputSchema'] = {
    type: 'object',
    additionalProperties: true,
    required: ['connector', 'kind', 'dryRun', 'users', 'matchCount'],
    properties: {
        connector: {
            type: 'object',
            required: ['guid', 'name', 'type'],
            properties: {
                guid: { type: 'string', description: 'Connector GUID' },
                name: { type: 'string', description: 'Connector display name' },
                type: { type: 'string', description: 'Connector type — always o365-admin here' }
            }
        },
        kind: { type: 'string', enum: ['mailbox', 'onedrive'], description: 'What was restored' },
        dryRun: { type: 'boolean', description: 'True when nothing was scheduled' },
        snapshotTimestamp: { type: 'string', description: 'The snapshot the search ran against (ISO 8601)' },
        filters: {
            type: 'object',
            additionalProperties: true,
            description: 'The filters as applied, time window normalized to ISO from/to'
        },
        users: {
            type: 'array',
            description: 'One row per requested account, resolved or not',
            items: {
                type: 'object',
                required: ['input', 'matchCount'],
                additionalProperties: true,
                properties: {
                    input: { type: 'string', description: 'The account reference as submitted' },
                    upn: { type: 'string', description: 'Resolved userPrincipalName' },
                    displayName: { type: 'string', description: 'Resolved display name' },
                    scope: { type: 'string', description: 'The folder subtree that was searched (human-readable)' },
                    matchCount: { type: 'integer', description: 'Matched items for this account' }
                }
            }
        },
        matchCount: { type: 'integer', description: 'Total items that matched (and restore, or would)' },
        matches: {
            type: 'array',
            description: 'The matched items, capped for reporting — matchCount holds the real total',
            items: {
                type: 'object',
                required: ['user', 'name', 'path', 'snapshotTimestamp'],
                additionalProperties: true,
                properties: {
                    user: { type: 'string', description: 'The account this item belongs to' },
                    name: { type: 'string', description: 'Item name — an email\'s subject, a file\'s name' },
                    path: { type: 'string', description: 'Exact masked backup path — the unambiguous retry handle' },
                    humanPath: { type: 'string', description: 'The same path with the masking undone, for reading' },
                    wasDeleted: {
                        type: 'boolean',
                        description: 'True when the item is deleted on the vendor side and restores from before its deletion'
                    },
                    updated: { type: 'string', description: 'When the backup registered the item change (ISO 8601)' },
                    snapshotTimestamp: { type: 'string', description: 'Snapshot the item restores from (ISO 8601)' }
                }
            }
        },
        jobCount: { type: 'integer', description: 'How many jobs were scheduled, or would be' },
        jobs: {
            type: 'array',
            description: 'The scheduled jobs — one per snapshot, large selections split by size. Empty on a dry run.',
            items: {
                type: 'object',
                required: ['jobId', 'snapshotId'],
                properties: {
                    jobId: { type: 'string', description: 'Job GUID — pass to check_restore_outcome when it finishes' },
                    snapshotId: { type: 'string', description: 'Snapshot this job reads from' },
                    snapshotTimestamp: { type: 'string', description: 'When that snapshot was taken (ISO 8601)' },
                    itemCount: { type: 'integer', description: 'Matched items in this job' },
                    paths: { type: 'array', items: { type: 'string' }, description: 'Container paths sent to the backend' }
                }
            }
        },
        warnings: {
            type: 'array',
            items: { type: 'string' },
            description:
                'Per-account soft misses: an unknown or ambiguous user, a missing folder, zero matches, an item '
                + 'deleted before the earliest retained snapshot. These never fail the call and never block the '
                + 'other accounts.'
        },
        problems: {
            type: 'array',
            items: { type: 'string' },
            description: 'Hard blockers (match caps exceeded) — a real run is refused while any is present.'
        }
    }
};

const M365_FILTERED_SHARED_INPUTS = {
    connector: SP_CONNECTOR_INPUT,
    users: {
        type: 'array',
        minItems: 1,
        items: { type: 'string' },
        description:
            'The accounts to restore for: UPNs (megan@tenant.com), display names, or the exact /Users/... backup '
            + 'paths a previous call reported. A missing or ambiguous account becomes a warning and never blocks '
            + 'the others.'
    },
    searchTerm: {
        type: 'string',
        description: 'Match item names / email subjects (case-insensitive word search).'
    },
    deletedOnly: {
        type: 'boolean',
        description:
            'Only items deleted from the source system. Each restores from the snapshot just before its deletion '
            + 'was recorded.'
    },
    startTime: {
        type: 'string',
        format: 'date-time',
        description:
            'Window start (ISO 8601), matched against the time the backup registered the item\'s change — for a '
            + 'deleted item, its deletion.'
    },
    endTime: {
        type: 'string',
        format: 'date-time',
        description: 'Window end (ISO 8601). With lookbackDays, the point the lookback counts back from.'
    },
    lookbackDays: {
        type: 'number',
        description: 'Alternative window: this many days back from endTime (or now). Not combinable with startTime.'
    },
    snaptime: {
        type: 'string',
        format: 'date-time',
        description:
            'Search this exact snapshot (must match one from get_snapshot_range; anything else is refused). '
            + 'Omit to search the latest one. Deleted matches still restore from before their own deletion.'
    },
    dryRun: SP_DRYRUN_INPUT,
    comment: {
        type: 'string',
        description: 'Free-text note stored on the restore job(s), e.g. the ticket it was raised for'
    }
} as const;

const RESTORE_M365_MAILBOX_TOOL = {
    name: 'restore_m365_mailbox',
    title: 'Restore M365 Exchange Online mailbox',
    annotations: TENANT_MUTATING_TOOL_ANNOTATIONS,
    description:
        'Search a user\'s backed-up mailbox with filters and restore every match in one call — "what Megan deleted '
        + 'from her Inbox last week", "mail about Falcon from March" — for several users at once. Runs against a '
        + 'Microsoft 365 (o365-admin) connector. '
        + 'This WRITES to the customer\'s production tenant and cannot be undone: confirm the filters with the user '
        + 'first, and ALWAYS start with dryRun true to preview what matches. At least one filter (searchTerm, '
        + 'deletedOnly, or a time window) is required. '
        + 'Without a folder, ONLY the Inbox is swept (recursively) — Deleted Items, or the whole mailbox via '
        + 'folder "Outlook", must be named explicitly. Calendar, Contacts and Tasks are folders of their own. '
        + 'Unknown users and zero matches are warnings, never errors, and never block the other users. '
        + 'To restore one whole folder, restore its single folder node with restore_snapshot_items instead; for '
        + 'other complex selections use search_snapshot_data with restore_snapshot_items.',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
            ...M365_FILTERED_SHARED_INPUTS,
            folder: {
                type: 'string',
                description:
                    'Mailbox folder to sweep: a mail folder under Outlook ("Inbox", "Sent Items", "Deleted Items", '
                    + 'nested like "Inbox/Reports"), a top-level container ("Calendar", "Contacts", "Tasks", '
                    + '"In-Place Archive"), or "Outlook" for the whole mail tree. Defaults to Inbox.'
            }
        },
        required: ['users']
    },
    outputSchema: M365_FILTERED_OUTPUT_SCHEMA
} as const satisfies AnnotatedTool;

const RESTORE_M365_ONEDRIVE_TOOL = {
    name: 'restore_m365_onedrive_data',
    title: 'Restore M365 OneDrive data',
    annotations: TENANT_MUTATING_TOOL_ANNOTATIONS,
    description:
        'Search a user\'s backed-up OneDrive with filters and restore every match in one call — "the files Megan '
        + 'deleted last month", "everything named budget in Reports" — for several users at once. Runs against a '
        + 'Microsoft 365 (o365-admin) connector. '
        + 'This WRITES to the customer\'s production tenant and cannot be undone: confirm the filters with the user '
        + 'first, and ALWAYS start with dryRun true to preview what matches. At least one filter (searchTerm, '
        + 'deletedOnly, or a time window) is required. '
        + 'Unknown users and zero matches are warnings, never errors, and never block the other users. '
        + 'To restore one whole folder, restore its single folder node with restore_snapshot_items instead; for '
        + 'other complex selections use search_snapshot_data with restore_snapshot_items.',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
            ...M365_FILTERED_SHARED_INPUTS,
            folder: {
                type: 'string',
                description:
                    'OneDrive folder to sweep: a document library ("Documents"), or a path inside one '
                    + '("Documents/Reports/2026" — the library segment may be omitted when there is only one). '
                    + 'Defaults to the user\'s whole OneDrive.'
            }
        },
        required: ['users']
    },
    outputSchema: M365_FILTERED_OUTPUT_SCHEMA
} as const satisfies AnnotatedTool;

export const RESTORE_TOOLS_REQUIRED_ACL: IToolRequiredAcl = {
    check_restore_availability: [
        { name: 'Devices', options: ['get'] },
        { name: 'DevJobs', options: ['get', 'put'] }
    ],
    restore_snapshot_items: [
        { name: 'CCScheduleSRestore', options: ['post'] },
        { name: 'Devices', options: ['get'] },
        // `history/latest` (GET) when no snaptime is given, then `history/range` (PUT).
        { name: 'History', options: ['get', 'put'] },
        // Attachment expansion for SharePoint list items and calendar items.
        { name: 'BSearch', options: ['get'] }
    ],
    search_sf_file_owners: [
        { name: 'Devices', options: ['get'] }
    ],
    restore_sf_files: [
        { name: 'CCScheduleSRestore', options: ['post'] },
        { name: 'Devices', options: ['get'] },
        { name: 'History', options: ['get', 'put'] }
    ],
    analyze_sf_related_records: [
        { name: 'CCScheduleSRestore', options: ['post'] },
        { name: 'Devices', options: ['get'] },
        { name: 'History', options: ['get', 'put'] },
        { name: 'DevJobs', options: ['get'] }
    ],
    // Resolution is bsearch under /Users plus `history/range` for the per-user snapshot;
    // a dry run needs no more than that, so the write permission is the only extra.
    restore_entra_user: [
        { name: 'CCScheduleSRestore', options: ['post'] },
        { name: 'Devices', options: ['get'] },
        { name: 'History', options: ['get', 'put'] },
        { name: 'BSearch', options: ['get'] }
    ],
    restore_entra_group: [
        { name: 'CCScheduleSRestore', options: ['post'] },
        { name: 'Devices', options: ['get'] },
        { name: 'History', options: ['get', 'put'] },
        { name: 'BSearch', options: ['get'] }
    ],
    // Resolution is bsearch under /SharePoint plus `history/range` for per-object
    // snapshots; a dry run needs no more than that, the write permission covers the rest.
    restore_sharepoint_site: [
        { name: 'CCScheduleSRestore', options: ['post'] },
        { name: 'Devices', options: ['get'] },
        { name: 'History', options: ['get', 'put'] },
        { name: 'BSearch', options: ['get'] }
    ],
    restore_sharepoint_item: [
        { name: 'CCScheduleSRestore', options: ['post'] },
        { name: 'Devices', options: ['get'] },
        { name: 'History', options: ['get', 'put'] },
        { name: 'BSearch', options: ['get'] }
    ],
    // Resolution and the filtered sweep are bsearch under /Users plus `history` for
    // snapshots; a dry run needs no more, the write permission covers the rest.
    restore_m365_mailbox: [
        { name: 'CCScheduleSRestore', options: ['post'] },
        { name: 'Devices', options: ['get'] },
        { name: 'History', options: ['get', 'put'] },
        { name: 'BSearch', options: ['get'] }
    ],
    restore_m365_onedrive_data: [
        { name: 'CCScheduleSRestore', options: ['post'] },
        { name: 'Devices', options: ['get'] },
        { name: 'History', options: ['get', 'put'] },
        { name: 'BSearch', options: ['get'] }
    ]
};

export const RESTORE_TOOLS_DEFINITIONS = [
    CHECK_RESTORE_AVAILABILITY_TOOL,
    RESTORE_SNAPSHOT_ITEMS_TOOL,
    SEARCH_SF_FILE_OWNERS_TOOL,
    RESTORE_SF_FILES_TOOL,
    ANALYZE_SF_RELATED_RECORDS_TOOL,
    RESTORE_ENTRA_USER_TOOL,
    RESTORE_ENTRA_GROUP_TOOL,
    RESTORE_SHAREPOINT_SITE_TOOL,
    RESTORE_SHAREPOINT_ITEM_TOOL,
    RESTORE_M365_MAILBOX_TOOL,
    RESTORE_M365_ONEDRIVE_TOOL
] as const;
