import type { TFolderRestoreMode, TMsVersionsRestoreMode, TRestoreMethod } from './restore.constants.js';

/** A snapshot as returned by `PUT /history/range` — `root` is the job's `SnapshotId`. */
export interface ISnapshotVersion {
    account?: string;
    root: string;
    size: string;
    tstamp: string;
    type: 'p' | 'c';
}

export interface ICreatedJobRef {
    /** Job guid, parsed from the `location` response header of `POST /jobs`. */
    jobId: string;
    location: string;
}

/**
 * The shape handed to `generateXmlBody(body, 'job')`.
 * `immediate: true` is emitted as the empty element `<immediate/>`.
 * `analyse` is the Salesforce related-records pre-restore count job.
 */
export interface ICreateJobBody {
    description: string;
    type: 'srestore' | 'analyse';
    immediate: boolean;
    priority: number;
    comment?: string;
    commands: {
        restore?: {
            RestoreConfig: {
                SnapshotId: string;
                Rules: IRestoreRules;
            };
        };
        analyse?: {
            AnalyseConfig: {
                VQueueNameSuffix: string;
                Action: 'CountIncludedRecordsForRestore';
                SnapshotId: string;
                Rules: {
                    RestoreRelated: string;
                    RestoreRecords: ISfRestoreRecords;
                };
            };
        };
    };
}

export interface IRestoreRules {
    Mode: {
        FolderRestoreMode: TFolderRestoreMode;
        FileConflictResolutionMode: 'Restore';
        Method: TRestoreMethod;
    };
    RestorePaths?: {
        Path: string[];
    };
    /** OneDrive item-version handling. Key chosen by `versionsModeKey`. */
    OneDriveRestoreMode?: Partial<Record<TMsVersionsRestoreMode, object>>;
    SharePointRestoreMode?: Partial<Record<TMsVersionsRestoreMode, object>>;
    /** Dynamics 365 record restore: 'true' restores related records too, 'false' only the record. */
    RestoreRelated?: string;
    Options?: {
        /** SharePoint term-store scope, e.g. `{ LocalTermStore: {} }`. */
        RestoreCategories?: Record<string, object>;
        /** Google Workspace Drive: restore sharing permissions along with the items. */
        IncludeDrivePermissions?: string;
        /** Entra ID multistep items: also restore related items ('true'/'false'). */
        IncludeRelatedItems?: string;
        /** Entra ID multistep items: overwrite existing related items ('true'/'false'). */
        OverwriteExistingItems?: string;
    };
    /** Zendesk ticket restore: which tags to include. */
    RestoreOptions?: {
        Tickets: {
            IncludeTags: {
                Tag: string[];
            };
        };
    };
    /** Salesforce: safe restore — automations stay disabled while the job runs. */
    DisableAutomations?: {
        AllAutomations: true;
    };
    /** Salesforce: source/target org environment (`production` | `sandbox`), sent on every SF restore. */
    EnvironmentRestoreInfo?: {
        SourceEnvironmentType: string;
        TargetEnvironmentType: string;
    };
    /** Salesforce record restore: replaces `RestorePaths` when every selected item is an SObject record. */
    RestoreRecords?: ISfRestoreRecords;
    /** Salesforce record restore method flag (`records-relink*`). */
    LinkExistingChildren?: string;
    /** Salesforce file/document restore: replaces `RestorePaths` for SFDocument selections. */
    RestoreFiles?: ISfRestoreFiles;
}

/**
 * `Rules.RestoreFiles` — Salesforce file (ContentDocument) restore. Mirrors
 * `SFFileTypeRestoreConfigType` in the webapp's `sf-file-type-restore.helper.ts`.
 * `File` entries are bare 18-char Salesforce ContentDocument ids (the bsearch `name`),
 * `OwnerId` an 18-char SF User id, `AlwaysCreateFile` a stringified boolean.
 */
export interface ISfRestoreFiles {
    AlwaysCreateFile?: string;
    IncludeFiles: {
        File: string[];
    };
    OwnerId?: string;
    LinkToRecords?: {
        SObject: {
            Name: string;
            Record: string[];
        }[];
    };
}

/** One user from `GET /devices/{d}/salesforce/users` — candidate file owner. */
export interface ISfAssociatedUser {
    Id: string;
    Name: string;
    Email: string;
}

export interface ISfRestoreRecords {
    SObject: {
        Name: string;
        IncludeRecords: {
            Record: string[];
        };
    }[];
}

/**
 * The subset of a bsearch entry the restore path builder needs.
 *
 * Field names match what `search_snapshot_data` already returns, so the model can
 * pass entries straight through. `pathRoot` is deliberately **not** taken from the
 * input: it is re-derived from `id` inside the helper so a hallucinated path cannot
 * widen the restore scope.
 */
export interface IRestoreItemInput {
    id: string;
    name: string;
    meta: IRestoreItemMeta;
    content?: {
        _type?: string;
        /** Relative download path (`/download/{alias}/{name}`) — used by the PST export. */
        _url?: string;
    };
    /** Presence-only XML node; bsearch omits deleted items unless explicitly asked for. */
    deleted?: boolean;
    /** ISO timestamp of the snapshot in which the item last changed — needed for deleted items. */
    updated?: string;
}

export interface IRestoreItemMeta {
    udt?: number | string;
    /** SharePoint list item / doc-lib file: triggers the attachment lookup. */
    logical_item_id?: string;
    logical_item_parts?: string;
    list_item_id?: string;
    version_id?: string;
    ng_drive_item_id?: string;
    ng_item_has_attachments?: string;
    /** Externally stored item: restores both the `[EXT]`-prefixed and plain node. */
    exto?: string;
    /** Planner attachment. */
    aexto?: string;
    sys?: string;
    'sf-readonly'?: string;
    'sf-standard'?: string;
    'sf-createable'?: string;
    [key: string]: string | number | undefined;
}

export interface IRestoreJobSiteNode {
    UrlToRelocate?: string;
    SubSites?: {
        Site?: IRestoreJobSiteNode;
    };
}

/**
 * The parts of a scheduled job's `Rules` the pre-flight reads.
 *
 * Deliberately a local, narrow view rather than `IRestoreConfigRules` from
 * `api-types/jobs-api.d.ts`: that interface declares `RestoreSites` and
 * `RestoreSharePoint` twice with conflicting shapes, which only compiles because
 * `skipLibCheck` hides it.
 */
export interface IRestoreJobRulesView {
    RestorePaths?: {
        Path?: string | string[];
    };
    RestoreSites?: {
        Site?: {
            URL?: string | string[];
        };
    };
    RestoreSharePoint?: {
        Site?: IRestoreJobSiteNode;
    };
}

export interface IRestoreJobSummary {
    guid: string;
    description?: string;
    type?: string;
    scheduled?: string;
    started?: string;
    /** Presence-only XML element — `''` when the job is running, absent otherwise. */
    active?: string | boolean;
    state?: string;
    /** ISO timestamp set by the engine when ANY item failed — never trust it alone, cross-check the stats. */
    failed?: string;
    /** ISO timestamp set when the job finished without a failure. */
    succeeded?: string;
    /** ISO timestamp set when the job was cancelled. */
    cancelled?: string;
    /** XML execution summary — exit reasons / completion details. */
    execsummary?: string;
    /** Statistics embedded in the job detail — the fallback when `GET /jobs/{id}/stats` is empty. */
    stats?: {
        stat?: { name: string; value: string; } | { name: string; value: string; }[];
    };
    commands?: {
        restore?: {
            RestoreConfig?: {
                SnapshotId?: string;
                Rules?: IRestoreJobRulesView;
            };
        };
    };
}

export interface IRestoreJobDetails {
    job: IRestoreJobSummary;
}

export interface IRestorabilityVerdict {
    id: string;
    restorable: boolean;
    reason?: string;
}

/** Resolved connector identity — needed for the UDT dispatch and the job description. */
export interface IResolvedConnector {
    guid: string;
    name: string;
    type: string;
}

/**
 * Result of `restoreSnapshotItems`. A normal selection yields a single job (`jobId`); a
 * selection too large for one job body is split, and then `jobs`/`jobCount` are set
 * instead — see `restore-batch.helper.ts`. The fields are mutually exclusive but typed as
 * optional so both shapes share one type.
 */
export interface IRestoreSnapshotItemsResult {
    // Index signature so this satisfies the tool handler's `result: { [x: string]: unknown }`.
    [key: string]: unknown;
    jobId?: string;
    jobs?: { jobId: string; pathCount: number; snapshotId: string; snapshotTimestamp: string; }[];
    jobCount?: number;
    connector: IResolvedConnector;
    /** Present while every job reads one snapshot; a multi-snapshot result carries them per job row. */
    snapshotId?: string;
    snapshotTimestamp?: string;
    restoreMethod: string;
    itemCount: number;
    paths: string[];
}
