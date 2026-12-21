import { z } from 'zod';
import { ConnectorGuidSchema } from '../entities/connector.schemas.js';
import {
    FOLDER_RESTORE_MODES,
    ITEM_ID_PATH_OFFSET,
    MS_VERSIONS_RESTORE_MODES,
    MULTISELECT_EXCLUSIVE_UDTS,
    SF_RESTORE_METHODS,
    VERSIONS_MODE_KEYS
} from '../../../tools/restore/restore.constants.js';
import { isUdtOneOf, UDTSF } from '../../../udt/index.js';

/** `meta.udt` arrives as a string over the wire; compare numerically. */
const toUdt = (udt: unknown): number => {
    const parsed = Number(udt);

    return Number.isFinite(parsed) ? parsed : 0;
};

/**
 * The Salesforce object name is the third segment of the item's parent path, which is
 * itself derived from the id (`<6 chars><20-char guid><path>`). Undefined when the id
 * carries no object segment, which would otherwise emit `<Name>undefined</Name>`.
 */
const sfObjectNameOf = (itemId: string): string | undefined =>
    itemId.slice(ITEM_ID_PATH_OFFSET).split('/').slice(0, -1).join('/').split('/')[2];

const refuseUnresolvableSfObjectNames = (
    items: { id: string; }[],
    ctx: z.RefinementCtx
) => {
    items.forEach((item, index) => {
        if (!sfObjectNameOf(item.id)) {
            ctx.addIssue({
                code: 'custom',
                path: ['items', index, 'id'],
                message: 'Item id carries no Salesforce object name (expected /Objects/<SObject>/<record>).'
            });
        }
    });
};

/**
 * One browsed item, in the shape `search_snapshot_data` already returns.
 *
 * `pathRoot` is intentionally absent: the restore helpers re-derive the path from `id`,
 * so a model that invents or edits a path cannot widen the restore scope. `meta` and
 * `content` stay loose because the path builder branches on connector-specific keys
 * (`logical_item_id`, `exto`, `aexto`, `logical_item_parts`, …).
 */
export const RestoreItemSchema = z.looseObject({
    id: z.string().min(1),
    name: z.string(),
    content: z.looseObject({
        _type: z.string().optional()
    }),
    meta: z.looseObject({
        udt: z.union([z.string(), z.number()]).optional()
    }),
    deleted: z.boolean().optional(),
    updated: z.string().optional()
});

/**
 * A selection containing the Global Term Store alongside anything else is refused
 * wholesale (webapp `checkMultiselectRestoreDisability`). Depends only on the input,
 * so it is enforced here rather than in the handler.
 */
const refuseMixedTermStoreSelection = (
    items: { meta: { udt?: string | number; }; }[],
    ctx: z.RefinementCtx
) => {
    if (items.length > 1 && items.some(item => isUdtOneOf(toUdt(item.meta.udt), MULTISELECT_EXCLUSIVE_UDTS))) {
        ctx.addIssue({
            code: 'custom',
            path: ['items'],
            message: 'The Global Term Store can only be restored on its own, not together with other items.'
        });
    }
};

export const SearchSfFileOwnersRequestSchema = z.object({
    device: ConnectorGuidSchema,
    /** Substring to match against Salesforce user names; omit to list from the top. */
    searchString: z.string().min(1).optional(),
    /** Opaque continuation token from a previous result's `nextPageToken`. */
    nextPageToken: z.string().min(1).optional()
});

export const RestoreSfFilesRequestSchema = z.object({
    device: ConnectorGuidSchema,
    items: z.array(RestoreItemSchema).min(1),
    snaptime: z.iso.datetime().optional(),
    comment: z.string().max(1000).optional(),
    /**
     * How an already-existing file is handled: 'create' adds a new file, 'update'
     * overwrites the existing one. Maps to `AlwaysCreateFile` ('true'/'false'); omitted
     * entirely in the webapp's simple mode, so omit unless the user chose one.
     */
    howToHandleExisting: z.enum(['create', 'update']).optional(),
    /** 18-char Salesforce User id (from search_sf_file_owners) to own the restored files. */
    ownerId: z.string().min(1).optional(),
    /** Records to link the restored files to, per SObject. */
    linkToRecords: z.array(z.object({
        name: z.string().min(1),
        recordIds: z.array(z.string().min(1)).min(1)
    })).optional()
});

export const AnalyzeSfRelatedRecordsRequestSchema = z.object({
    device: ConnectorGuidSchema,
    /** Salesforce SObject records — every id must resolve to an object name. */
    items: z.array(RestoreItemSchema).min(1),
    snaptime: z.iso.datetime().optional(),
    /** Count related records too (webapp: full-restore / records-relink-recreate). Default true. */
    restoreRelated: z.boolean().optional(),
    /** How long to wait for the analysis job before returning partial counts. */
    maxWaitSeconds: z.number().int().min(5).max(120).optional()
}).superRefine(({ items }, ctx) => refuseUnresolvableSfObjectNames(items, ctx));

export const CheckRestoreAvailabilityRequestSchema = z.object({
    device: ConnectorGuidSchema,
    items: z.array(RestoreItemSchema).min(1),
    /** Skip the (two-request) lookup for an already-running restore on the same paths. */
    checkActiveJobs: z.boolean().optional()
    // NOTE: deliberately no selection refinements here — this read-only tool's job is to
    // *report* blockers, so a blocked selection must reach the handler, not be rejected.
});

export const RestoreSnapshotItemsRequestSchema = z.object({
    device: ConnectorGuidSchema,
    items: z.array(RestoreItemSchema).min(1),
    snaptime: z.iso.datetime().optional(),
    comment: z.string().max(1000).optional(),
    /*
     * ---------------------------------------------------------------------------
     * Restore options below are a deliberate v1 subset of the web app's
     * `IAdditionalParameters`. Each is independently removable if product decides the
     * MCP should offer fewer knobs — nothing else depends on them.
     * ---------------------------------------------------------------------------
     */
    /**
     * ToFolder vs InPlace (default). NOTE: the web UI additionally gates this behind
     * `RestoreToFolderCapability`, a capability token the MCP does not currently read —
     * so exposing it here is slightly more permissive than the UI. Drop this input if
     * capability parity is required first.
     */
    restoreToFolder: z.boolean().optional(),
    /** `Mode.FolderRestoreMode`; the web app defaults to DeltaAppend. */
    folderRestoreMode: z.enum(FOLDER_RESTORE_MODES).optional(),
    /**
     * OneDrive/SharePoint item-version handling. Pairs with `versionsModeKey`, which
     * chooses the rule key (default OneDriveRestoreMode). The web UI only offers this
     * when the connector has the corresponding versions feature enabled — a check the
     * MCP does not make. When set, file (non-folder) items are additionally expanded
     * with their version nodes before path building, as the web app's OneDrive file
     * restore does.
     */
    restoreVersion: z.enum(MS_VERSIONS_RESTORE_MODES).optional(),
    versionsModeKey: z.enum(VERSIONS_MODE_KEYS).optional(),
    /**
     * SharePoint file-version restore. Changes path building wholesale — the per-item
     * attachment expansion is bypassed in favour of `generateSPPaths` — and also
     * triggers the file-version expansion for non-folder items.
     */
    restoreSPVersions: z.enum(MS_VERSIONS_RESTORE_MODES).optional(),
    /**
     * Dynamics 365 records only: true restores related records along with the selected
     * record, false restores only the record itself. The web app's Dynamics dialog
     * always sends one of the two, so presence (not truth) is what emits the rule.
     */
    restoreRelated: z.boolean().optional(),
    /**
     * Google Workspace Drive items only: restore sharing permissions together with the
     * items. The web UI offers this only when the snapshot carries a
     * `supports_permissions` meta key — a pre-check the MCP does not make.
     */
    includeDrivePermissions: z.boolean().optional(),
    /**
     * Zendesk ticket restore only: tags to include on the restored tickets. Emitted
     * only when non-empty, matching the web app.
     */
    zendeskTicketTags: z.array(z.string().min(1)).optional(),
    /**
     * SharePoint site in-place restore only: also restore the site-collection (local)
     * term store — `Options.RestoreCategories.LocalTermStore`. The web UI additionally
     * gates this behind the term-store feature being enabled on the connector.
     */
    restoreLocalTermStore: z.boolean().optional(),
    /**
     * Entra ID (azure-ad) multistep items only (groups, roles, units, service
     * principals, policies): also restore items related to the selection —
     * `Options.IncludeRelatedItems`. The web wizard pairs it with
     * `azureOverwriteExistingItems`. Ignored for other connectors.
     */
    azureRestoreRelatedItems: z.boolean().optional(),
    /**
     * Entra ID only, meaningful with `azureRestoreRelatedItems: true`: overwrite
     * existing related items instead of only creating missing ones —
     * `Options.OverwriteExistingItems`. Ignored for other connectors.
     */
    azureOverwriteExistingItems: z.boolean().optional(),
    /**
     * Salesforce record restores only (every selected item is an SObject record): how
     * related records are handled. Maps to `LinkExistingChildren` / `RestoreRelated`
     * exactly as the web app's SF multistep restore does. Ignored for other connectors.
     */
    sfRestoreMethod: z.enum(SF_RESTORE_METHODS).optional(),
    /**
     * Salesforce safe restore: keep org automations (triggers, flows, workflow rules)
     * disabled while the restore job runs — `DisableAutomations.AllAutomations`.
     * Ignored for other connectors.
     */
    sfSafeRestore: z.boolean().optional(),
    /**
     * Drop selected items that already sit inside another selected item. Defaults to
     * **off**, matching the web app, which only de-nests a recursive-search selection:
     * the containment test is a plain string `includes`, so on a flat listing it would
     * wrongly drop a sibling whose path merely starts with another's (`/a/doc` vs
     * `/a/doc2`). Only set it for a selection gathered by recursive search.
     */
    deNestSelection: z.boolean().optional()
}).superRefine(({ items }, ctx) => {
    refuseMixedTermStoreSelection(items, ctx);

    // A selection made up entirely of Salesforce records is restored via RestoreRecords,
    // which needs an object name per item. Whether that path is taken is decided by the
    // items' udt, so it is knowable here without calling the API.
    if (items.every(item => toUdt(item.meta.udt) === UDTSF.SFSObjectRecord)) {
        refuseUnresolvableSfObjectNames(items, ctx);
    }
});

/**
 * Entra ID user-object restore.
 *
 * `connector` is a guid or a full/partial name, left free-form on purpose so a name
 * works; the resolver decides which it was and refuses to guess between matches.
 *
 * NOTE: no `.default()` anywhere here. A JSON-schema default is materialized into the
 * parsed arguments before the handler runs, and both `dryRun` and `deletedOnly` are
 * tested for *presence* — `dryRun` falls back to true in discovery mode and false in
 * named mode, which a default would silently defeat (see `scripts/restore-smoke.mjs`).
 */
export const RestoreEntraUserRequestSchema = z.object({
    connector: z.string().min(1).max(200).optional(),
    /**
     * UPNs, display names, or Entra object ids. Omit entirely, with `deletedOnly: true`,
     * to discover every deleted user object instead.
     */
    users: z.array(z.string().min(1).max(320)).max(200).optional(),
    /**
     * Restrict to objects that are deleted in the directory. With `users`, live accounts
     * are refused; without `users`, this is what selects discovery mode.
     */
    deletedOnly: z.boolean().optional(),
    /** Resolve and report without scheduling. Defaults to true in discovery mode. */
    dryRun: z.boolean().optional(),
    /** Snapshot to resolve the directory against. Defaults to the connector's latest. */
    snaptime: z.iso.datetime().optional(),
    /** Discovery window, applied to when the deletion was recorded. */
    deletedFrom: z.iso.datetime().optional(),
    deletedTo: z.iso.datetime().optional(),
    comment: z.string().max(1000).optional()
}).superRefine((params, ctx) => {
    if (!params.users?.length && !params.deletedOnly) {
        ctx.addIssue({
            code: 'custom',
            path: ['users'],
            message: 'Pass users to restore named accounts, or deletedOnly: true to discover deleted ones.'
        });
    }

    if (params.deletedFrom && params.deletedTo && Date.parse(params.deletedFrom) > Date.parse(params.deletedTo)) {
        ctx.addIssue({ code: 'custom', path: ['deletedFrom'], message: 'deletedFrom must not be after deletedTo.' });
    }
});

/**
 * Entra ID group-object restore. Same shape as the user tool, plus the two related-items
 * flags the web app's wizard sends. Same no-`.default()` rule: `dryRun`, `deletedOnly` and
 * `includeRelatedItems` are all tested for presence.
 */
export const RestoreEntraGroupRequestSchema = z.object({
    connector: z.string().min(1).max(200).optional(),
    /** Group display names, mail addresses, or Entra object ids. */
    groups: z.array(z.string().min(1).max(320)).max(200).optional(),
    deletedOnly: z.boolean().optional(),
    dryRun: z.boolean().optional(),
    snaptime: z.iso.datetime().optional(),
    deletedFrom: z.iso.datetime().optional(),
    deletedTo: z.iso.datetime().optional(),
    comment: z.string().max(1000).optional(),
    /** Also restore members, owners and memberships — `Options.IncludeRelatedItems`. */
    includeRelatedItems: z.boolean().optional(),
    /** Only meaningful with `includeRelatedItems` — `Options.OverwriteExistingItems`. */
    overwriteExistingItems: z.boolean().optional()
}).superRefine((params, ctx) => {
    if (!params.groups?.length && !params.deletedOnly) {
        ctx.addIssue({
            code: 'custom',
            path: ['groups'],
            message: 'Pass groups to restore named groups, or deletedOnly: true to discover deleted ones.'
        });
    }

    if (params.deletedFrom && params.deletedTo && Date.parse(params.deletedFrom) > Date.parse(params.deletedTo)) {
        ctx.addIssue({ code: 'custom', path: ['deletedFrom'], message: 'deletedFrom must not be after deletedTo.' });
    }

    if (params.overwriteExistingItems && !params.includeRelatedItems) {
        ctx.addIssue({
            code: 'custom',
            path: ['overwriteExistingItems'],
            message: 'overwriteExistingItems only applies together with includeRelatedItems.'
        });
    }
});

/*
 * ---------------------------------------------------------------------------
 * SharePoint resolve-by-URL/name restores.
 *
 * Same no-`.default()` rule as the Entra schemas: `dryRun` and
 * `restoreLocalTermStore` are tested for presence in the handler.
 * ---------------------------------------------------------------------------
 */

/** A site or item reference: a URL, a display title / file name, or an exact backup path. */
const SharepointRefSchema = z.string().min(1).max(2000);

export const RestoreSharepointSiteRequestSchema = z.object({
    /** Guid, or full/partial name, of the Microsoft 365 connector. */
    connector: z.string().min(1).max(200).optional(),
    /** Sites to restore whole, by URL, display title, or exact backup path. */
    sites: z.array(SharepointRefSchema).min(1).max(50),
    /** Must name a real snapshot; omit to restore each site from where it was last seen. */
    snaptime: z.iso.datetime().optional(),
    /** Resolve and preview paths + snapshots without scheduling anything. */
    dryRun: z.boolean().optional(),
    /** Also restore the site-collection (local) term store — kept from our implementation. */
    restoreLocalTermStore: z.boolean().optional(),
    comment: z.string().max(1000).optional()
});

export const RestoreSharepointItemRequestSchema = z.object({
    connector: z.string().min(1).max(200).optional(),
    /** Scopes name lookups to one site (URL, title, or backup path). Recommended. */
    site: SharepointRefSchema.optional(),
    /** Files/items to restore, by name, full item URL, or exact backup path. */
    items: z.array(SharepointRefSchema).min(1).max(200),
    snaptime: z.iso.datetime().optional(),
    dryRun: z.boolean().optional(),
    comment: z.string().max(1000).optional()
});

/**
 * Shared filter surface of the two filtered M365 restore tools (KART adoption).
 * At least one filter is required — a filterless call would sweep the whole scope, and
 * whole-folder restores belong to restore_snapshot_items (one path, one job).
 * `lookbackDays` counts back from `endTime`-or-now and cannot combine with `startTime`.
 */
const m365FilteredShape = {
    /** Guid, or full/partial name, of the Microsoft 365 connector. */
    connector: z.string().min(1).max(200).optional(),
    /** Accounts to restore for: UPN, display name, or exact `/Users/...` backup path. */
    users: z.array(z.string().min(1).max(500)).min(1).max(25),
    /** Matched against item names / email subjects, case-insensitively. */
    searchTerm: z.string().min(1).max(200).optional(),
    /** Only items deleted from the source system (restored from their pre-deletion state). */
    deletedOnly: z.boolean().optional(),
    /** Window start — matched against the time the backup registered the item change. */
    startTime: z.iso.datetime().optional(),
    /** Window end; defaults to now when only `lookbackDays` is given. */
    endTime: z.iso.datetime().optional(),
    /** Alternative window form: this many days back from `endTime` or now. */
    lookbackDays: z.number().int().positive().max(3660).optional(),
    /** Must name a real snapshot to browse; omit to search the latest one. */
    snaptime: z.iso.datetime().optional(),
    /** Resolve, search and preview matches + snapshots without scheduling anything. */
    dryRun: z.boolean().optional(),
    comment: z.string().max(1000).optional()
};

const refineM365Filters = (
    params: { searchTerm?: string; deletedOnly?: boolean; startTime?: string; endTime?: string; lookbackDays?: number; },
    ctx: z.RefinementCtx
) => {
    if (!params.searchTerm && !params.deletedOnly && !params.startTime && !params.endTime && !params.lookbackDays) {
        ctx.addIssue({
            code: 'custom',
            message: 'Pass at least one filter (searchTerm, deletedOnly, or a time window) — to restore a whole '
                + 'folder, restore its single folder node with restore_snapshot_items instead.'
        });
    }

    if (params.lookbackDays && params.startTime) {
        ctx.addIssue({
            code: 'custom',
            path: ['lookbackDays'],
            message: 'lookbackDays counts back from endTime (or now) and cannot be combined with startTime.'
        });
    }
};

export const RestoreM365MailboxRequestSchema = z.object({
    ...m365FilteredShape,
    /**
     * Mailbox folder scope: a mail folder under Outlook ("Inbox", "Sent Items",
     * "Deleted Items", nested like "Inbox/Reports") or a top-level container
     * ("Calendar", "Contacts", "Tasks", "In-Place Archive", "Outlook"). Defaults to
     * Inbox recursively — Deleted Items is never swept unless named explicitly.
     */
    folder: z.string().min(1).max(500).optional()
}).superRefine(refineM365Filters);

export const RestoreM365OnedriveRequestSchema = z.object({
    ...m365FilteredShape,
    /** OneDrive folder scope, e.g. "Documents" (library) or "Documents/Reports/2026". */
    folder: z.string().min(1).max(500).optional()
}).superRefine(refineM365Filters);
