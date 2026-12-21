/**
 * Restore allow/deny rules, mirrored from KeepitWebApp.
 *
 * Sources (keep in sync — a divergence here means the MCP offers restores the web UI
 * hides, or refuses ones it allows):
 *  - `app/src/components/restore/browsing-restore.helper.ts`            (SF_*, D365_*)
 *  - `app/src/components/restore/connectors/azure/azure-restore.helper.ts`
 *  - `app/src/components/restore/connectors/azure-do/azure-do-restore.constants.ts`
 *  - `app/src/components/restore/connectors/zendesk/zendesk-restore.helper.ts`
 *  - `app/src/components/restore/connectors/o365/o365-restore.constants.ts`
 *  - `app/src/pages/browsing-page/browsing.helper.ts`                   (RESTORE_AZURE_UDTS)
 */
import {
    UDTAD,
    UDTADO,
    UDTD365,
    UDTO365,
    UDTSF,
    UDTZD
} from '../../udt/index.js';

export type TFolderRestoreMode = 'DeltaAppend' | 'DeltaRestore';
export type TRestoreMethod = 'ToFolder' | 'InPlace';
export type TMsVersionsRestoreMode = 'RestoreLatestVersionOnly' | 'RecreateDocument';
export type TVersionsModeKey = 'OneDriveRestoreMode' | 'SharePointRestoreMode';

export const FOLDER_RESTORE_MODES = ['DeltaAppend', 'DeltaRestore'] as const;
export const MS_VERSIONS_RESTORE_MODES = ['RestoreLatestVersionOnly', 'RecreateDocument'] as const;
export const VERSIONS_MODE_KEYS = ['OneDriveRestoreMode', 'SharePointRestoreMode'] as const;

/**
 * Salesforce record restore methods, mirroring `SFRestoreMethodEnum`
 * (`app/src/store/connectors-slice/salesforce/restore/salesforce-restore.interface.ts`).
 * Mapping to rules (webapp `scheduleSelectiveItemsRestore`):
 *  - records-only            → nothing extra
 *  - records-relink          → LinkExistingChildren
 *  - records-relink-recreate → LinkExistingChildren + RestoreRelated
 *  - full-restore            → RestoreRelated
 */
export const SF_RESTORE_METHODS = [
    'records-only',
    'records-relink',
    'records-relink-recreate',
    'full-restore'
] as const;
export type TSfRestoreMethod = typeof SF_RESTORE_METHODS[number];

/** Device attribute holding the Salesforce environment type (`production` | `sandbox`). */
export const SF_ENVIRONMENT_ATTRIBUTE = 'sf_environment_type';
export const SF_DEFAULT_ENVIRONMENT = 'production';

/** Mirrors `cloudTypeConstants` in `app/src/helpers/devices.helper.ts`. */
export const CLOUD_TYPES = {
    OFFICE365: 'o365-admin',
    AZURE_AD: 'azure-ad',
    GSUITE: 'gsuite',
    SFORCE: 'sforce',
    AZURE_DO: 'azure-do',
    POWER_BI: 'powerbi',
    DYNAMICS365: 'dynamics365',
    ZENDESK: 'zendesk',
    OKTA: 'okta',
    DOCUSIGN: 'docusign',
    MIRO: 'miro',
    JIRA: 'jira',
    CONFLUENCE: 'confluence',
    BAMBOOHR: 'bamboohr',
    SLACK: 'slack',
    GITHUB: 'github',
    MONDAY: 'monday',
    GITLAB: 'gitlab',
    SERVICENOW: 'servicenow',
    AUTODESK: 'autodesk-forma'
} as const;

export const DSL_CLOUD_TYPES: readonly string[] = [
    CLOUD_TYPES.OKTA,
    CLOUD_TYPES.DOCUSIGN,
    CLOUD_TYPES.MIRO,
    CLOUD_TYPES.JIRA,
    CLOUD_TYPES.CONFLUENCE,
    CLOUD_TYPES.BAMBOOHR,
    CLOUD_TYPES.SLACK,
    CLOUD_TYPES.GITHUB,
    CLOUD_TYPES.MONDAY,
    CLOUD_TYPES.GITLAB,
    CLOUD_TYPES.SERVICENOW,
    CLOUD_TYPES.AUTODESK
];

export const SF_RESTORE_DISABLED_UDTS: readonly number[] = [
    UDTSF.SFSObjects,
    UDTSF.SFSObject,
    UDTSF.SFAttachments,
    UDTSF.SFAttachment,
    UDTSF.SFDocuments,
    UDTSF.SFMetadataTypes,
    UDTSF.SFMetadataType,
    UDTSF.SFMetadataFolder
];

/** Dynamics 365 restores *only* these instance-level UDTs. */
export const D365_INSTANCE_UDTS: readonly number[] = [
    UDTD365.D365CRMEntityInstance,
    UDTD365.ModelDrivenAppInstance,
    UDTD365.PowerPageSiteInstance,
    UDTD365.PowerAutomateDesktopFlow,
    UDTD365.PowerAutomateCloudFlow
];

export const O365_RESTORE_DISABLED_UDTS: readonly number[] = [
    UDTO365.Users,
    UDTO365.Groups,
    UDTO365.GroupChannelWikiTabs,
    UDTO365.GroupChannelWikiImages,
    UDTO365.GroupChannelWikiImage,
    UDTO365.GroupChannelWikiTab,
    UDTO365.GroupChannelWikiPage,
    UDTO365.GroupChannelWikiSection,
    UDTO365.MSGSites,
    312160,
    312161,
    312162,
    UDTO365.MSGSiteWebPartPage
];

export const AZURE_DISABLED_RESTORE_UDTS: readonly number[] = [
    UDTAD.ADTenantSettings,
    UDTAD.ADDevices,
    UDTAD.ADAuditLogs,
    UDTAD.ADSignInLogs,
    UDTAD.ADSignInLogsYear,
    UDTAD.ADSignInLogsMonth,
    UDTAD.ADSignInLogsDay,
    UDTAD.ADSignInLogsDaySubInterval,
    UDTAD.ADSignInLogsRecord,
    UDTAD.ADDirectoryLogs,
    UDTAD.ADDirectoryLogsYear,
    UDTAD.ADDirectoryLogsMonth,
    UDTAD.ADDirectoryLogsDay,
    UDTAD.ADDirectoryLogsDaySubInterval,
    UDTAD.ADDirectoryLogsRecord,
    UDTAD.ADGroupAssignedUserLicense,
    UDTAD.ADGroupPhoto,
    UDTAD.ADGroupPolicy,
    UDTAD.ADGroupsPolicies,
    UDTAD.ADGroupsPolicy,
    6651000,
    UDTAD.ADBitLocker,
    6651100,
    UDTAD.ADRecoveryKey,
    UDTAD.ADLocalAdminPasswords,
    UDTAD.ADLocalCredential,
    UDTAD.ADUserAuthMethods,
    UDTAD.ADUserPhoneMethods,
    UDTAD.ADUserMobilePhoneMethod,
    UDTAD.ADUserAlternateMobilePhoneMethod,
    UDTAD.ADUserOfficePhoneMethod,
    UDTAD.ADUserEmailMethods,
    UDTAD.ADUserEmailMethod,
    UDTAD.ADRegistrationCampaignSettings,
    UDTAD.ADRegistrationCampaignSettingsExcludeTargets,
    UDTAD.ADRegistrationCampaignAuthMethod,
    UDTAD.ADRegistrationCampaignAuthMethodIncludeTargets,
    UDTAD.ADRegistrationCampaignSettingsDefinition
];

/**
 * Entra ID registration-campaign UDTs. The web UI hides the plain row-level restore
 * action for these (`checkIfAzureRestoreAllowed` + `!` at the call site) and routes
 * them to the Azure multistep restore wizard instead — which this port does not cover.
 * Treat them as not restorable here.
 */
export const AZURE_MULTISTEP_ONLY_UDTS: readonly number[] = [
    UDTAD.ADRegistrationCampaignSettings,
    UDTAD.ADRegistrationCampaignSettingsExcludeTargets,
    UDTAD.ADRegistrationCampaignAuthMethod,
    UDTAD.ADRegistrationCampaignAuthMethodIncludeTargets,
    UDTAD.ADRegistrationCampaignSettingsDefinition
];

export const ZENDESK_DISABLED_RESTORE_UDTS: readonly number[] = [
    UDTZD.ZDUsers,
    UDTZD.ZDMacros,
    UDTZD.ZDAutomations,
    UDTZD.ZDTickets,
    UDTZD.ZDTriggers,
    UDTZD.ZDViews,
    UDTZD.ZDOrganizations,
    UDTZD.ZDGroups,
    UDTZD.ZDTicketsList,
    UDTZD.ZDTicketMetadata,
    UDTZD.ZDEndUsers,
    UDTZD.ZDTeamMembers,
    UDTZD.ZDUsersMetaData,
    UDTZD.ZDOrganizationsList,
    UDTZD.ZDOrgMetaData
];

export const AZURE_DO_DISABLED_RESTORE_UDTS: readonly number[] = [
    UDTADO.ADOOrganizations,
    UDTADO.ADOOrganization,
    11121340,
    11121341,
    11121342,
    11121360,
    11121361,
    11121362,
    UDTADO.ADOSprints,
    UDTADO.ADOBacklogs,
    UDTADO.ADOBoards,
    UDTADO.ADOBoard,
    UDTADO.ADOBacklog,
    UDTADO.ADOAzureRepos,
    UDTADO.ADOGitRepos,
    UDTADO.ADOGitRepo,
    UDTADO.ADOGitRootFolder,
    UDTADO.ADOGitObjects,
    UDTADO.ADOGitObjectsPack,
    UDTADO.ADOGitPackFile,
    UDTADO.ADOGitIndexFile,
    UDTADO.ADOGitObjectsInfo,
    UDTADO.ADOGitCommitGraph,
    UDTADO.ADOGitRefs,
    UDTADO.ADOGitBranches,
    UDTADO.ADOGitBranch,
    UDTADO.ADOGitTags,
    UDTADO.ADOGitTag,
    UDTADO.ADOGitHEAD,
    UDTADO.ADOGitWindowsScript,
    UDTADO.ADOGitLinuxScript
];

/**
 * A multi-selection containing the Global Term Store alongside anything else is
 * refused wholesale (`checkMultiselectRestoreDisability`).
 */
export const MULTISELECT_EXCLUSIVE_UDTS: readonly number[] = [UDTO365.MSGGlobalTermStore];

/** The item id layout is `<6 chars><20-char connector guid><path>`. */
export const ITEM_ID_PATH_OFFSET = 26;
export const ITEM_ID_GUID_OFFSET = 6;

/** Origin marker in the job description, so MCP-issued restores are attributable. */
export const RESTORE_JOB_ORIGIN = '[mcp]';

/*
 * ---------------------------------------------------------------------------
 * Entra ID (azure-ad) user-object restore.
 *
 * Verified against five azure-ad test connectors. The directory tree is flat and
 * GUID-named:
 *
 *   /Users/<object guid, masked>     udt 6110000 (ADUser)
 *   /Groups/<object guid, masked>    udt 6210000 (ADGroup)
 *   /Units, /Roles, /Policies, /Applications, /ServicePrincipals, /Devices, /Intune, /AuditLogs
 *
 * A user node's meta carries the directory attributes directly — `userprincipalname`
 * (filterable server-side, exact), `displayname`, `objectid` (= the node name, unmasked)
 * — plus `dname` as `"<display name> - <UPN>"`.
 *
 * A deleted user object stays in the tree with `<deleted/>` set, and its `updated` is the
 * snapshot in which the DELETION was recorded — so the snapshot it was last alive in is
 * the one strictly before that, which is what `resolveSnapshot`'s reverse range finds.
 * A user whose tombstone lands in the earliest retained snapshot has no such snapshot and
 * cannot be restored from backup at all.
 * ---------------------------------------------------------------------------
 */

/** Entra ID user objects live directly under this path. */
export const ENTRA_USERS_ROOT = '/Users';

/** The user-object type; anything else under `/Users` is not a directory user. */
export const ENTRA_USER_UDT = UDTAD.ADUser;

/** Meta key holding the UPN — indexed, so it can be filtered on exactly. */
export const ENTRA_UPN_META_KEY = 'userprincipalname';

/** How many candidate nodes a fuzzy name search fetches before giving up on narrowing. */
export const MAX_USER_CANDIDATES = 25;

/**
 * How many of those an ambiguity message actually names. A broad term can match a large
 * part of the directory, and an error listing all of it is unreadable — and unhelpful,
 * since the fix is a more specific reference rather than picking from the list.
 */
export const MAX_REPORTED_CANDIDATES = 10;

/**
 * How many deleted user objects `deletedOnly` discovery reports in one call. Discovery is
 * a listing, not a search: a directory with hundreds of tombstones should paginate rather
 * than return a payload no assistant can reason about.
 */
export const MAX_ENTRA_DISCOVERY_RESULTS = 100;

/**
 * The caveat that must reach the user after a real restore, from Keepit's help and KART's
 * testing: the restore engine — not this server — decides per user whether the object is
 * soft-restored from the Entra recycle bin or recreated from backup, and only the second
 * case invalidates the credentials.
 */
export const ENTRA_USER_RESTORE_CAVEAT =
    'The restore engine decides per user whether to soft-restore the object from the Entra ID recycle bin '
    + '(the object id is kept and the user can sign in as before) or to recreate it from backup '
    + '(a NEW object id, and the user cannot sign in until an administrator resets their password). '
    + 'Tell the user this: any account that had to be recreated needs a password reset before it works again.';

/**
 * The data boundary, stated on the tool so an assistant cannot talk itself into a cascade:
 * the directory object and the user's content are separate restores on separate connectors.
 */
export const ENTRA_USER_SCOPE_NOTE =
    'This restores the Entra ID user OBJECT only — the directory account and its attributes. '
    + 'It never restores mailbox, OneDrive or any other Microsoft 365 content, which lives on a separate '
    + 'o365-admin connector and must be asked for explicitly (restore_snapshot_items).';

/*
 * ---------------------------------------------------------------------------
 * Entra ID group-object restore.
 *
 * Same flat tree as users: `/Groups/<object guid, masked>`, udt 6210000. A group has no
 * UPN — its `dname` is the display name alone — so the indexed exact match is `mail`
 * (verified filterable), and `deducedgrouptype` separates `Microsoft365` from `Security`.
 *
 * Beneath each group sit `Members` / `Owners` / `Memberships` (plus Licenses and role
 * assignments), whose entries carry a `redirect` to the real object and, for hybrid
 * accounts, `onpremisessyncenabled`. Those are what `IncludeRelatedItems` re-creates, and
 * what the dry run counts.
 * ---------------------------------------------------------------------------
 */

export const ENTRA_GROUPS_ROOT = '/Groups';
export const ENTRA_GROUP_UDT = UDTAD.ADGroup;

/** A group's indexed identity key — the mail address; groups have no UPN. */
export const ENTRA_GROUP_MAIL_META_KEY = 'mail';

/** Meta key holding `Microsoft365` or `Security`. */
export const ENTRA_GROUP_TYPE_META_KEY = 'deducedgrouptype';

/** The child containers `IncludeRelatedItems` acts on, counted for the dry-run preview. */
export const ENTRA_GROUP_RELATED_NODES = ['Members', 'Owners', 'Memberships'] as const;

/** Marks a member synced from on-premises AD, which cannot be recreated cloud-side. */
export const ENTRA_HYBRID_META_KEY = 'onpremisessyncenabled';

/**
 * The group caveat, in the web app's own words
 * (`react.components.azure-ad…restore-all-entities.step3.groups-selected-info`).
 */
export const ENTRA_GROUP_RESTORE_CAVEAT =
    'A restored group gets a NEW object id and creation time, and its relationships to linked objects are '
    + 're-established. Restoring the same group twice from the same snapshot can therefore create duplicates — '
    + 'check the outcome with check_restore_outcome before re-running.';

/** Said on the tool so an assistant cannot turn one request into a cascade of restores. */
export const ENTRA_GROUP_SCOPE_NOTE =
    'This restores the Entra ID group OBJECT — the group and its attributes, and with includeRelatedItems its '
    + 'members, owners and memberships. It never restores the content of a Microsoft 365 group (mailbox, files, '
    + 'Teams messages), which lives on a separate o365-admin connector and must be asked for explicitly.';

/** Hybrid members are the part of a related-items restore that silently will not work. */
export const ENTRA_HYBRID_MEMBERS_NOTE =
    'Some members are synced from on-premises Active Directory. Those cannot be recreated in the cloud by a '
    + 'restore — say so rather than promising the group will come back complete.';

/*
 * ---------------------------------------------------------------------------
 * SharePoint resolve-by-URL/name restore.
 *
 * Verified against a live o365-admin connector (`ic51jr-xx1mdd-xjkni6`): site nodes sit
 * flat under `/SharePoint`, one per site (subsites included), udt 311100 (MSGSite).
 * A site node's `name` is the RAW site URL, its id segment is the masked form, `dname`
 * is the display title, and meta carries `site_url` (indexed — exact, case-sensitive
 * filter) plus `site_id`. `enableNameSearch` matches both the URL and the title,
 * case-insensitively.
 *
 * Files inside a site (`DocLibs/<Library>/Content/...`, udt 313320) resolve exactly with
 * a recursive `itemName=<file name>` lookup; a recursive name *search* also matches the
 * per-file system/field nodes, so it is only a fallback.
 * ---------------------------------------------------------------------------
 */

/** Every SharePoint site node lives directly under this path. */
export const SP_SITES_ROOT = '/SharePoint';

/** The site-node type. `MSGSites` (311000) is the root container and stays unrestorable. */
export const SP_SITE_UDT = UDTO365.MSGSite;

/** Indexed meta key holding the raw site URL — exact and case-sensitive. */
export const SP_SITE_URL_META_KEY = 'site_url';

/** How many candidate nodes a fuzzy site/item lookup fetches before giving up. */
export const MAX_SP_RESOLVE_CANDIDATES = 25;

/* ---------------------------------------------------------------------------
 * Microsoft 365 filtered restore (restore_m365_mailbox / restore_m365_onedrive_data,
 * adopted from KART's filtered-restore tools).
 *
 * Verified against a live o365-admin connector (`ic51jr-xx1mdd-xjkni6`): user nodes sit
 * under `/Users`, one per account, udt 2000 (ModernUser); `name` is the directory guid,
 * meta carries `upn` (indexed — exact, case-sensitive filter), `mail`, `displayname`,
 * and `dname` ("Display Name - UPN"). `enableNameSearch` matches dname tokens
 * case-insensitively.
 *
 * A user's children: `Outlook` (101000) holding the mail folders (Inbox, Sent Items,
 * Deleted Items, ... — udt 101010), with `Calendar` (102000), `Contacts` (103000),
 * `Tasks` (104000) and `In-Place Archive` (105000) as TOP-LEVEL siblings, not inside
 * Outlook. Emails are udt 100102 with `subject`/`from`/`to`/`date`/`received` meta;
 * `enableNameSearch` matches their subject-derived names.
 *
 * OneDrive files live under `OneDriveSP/DocLibs/<Library>/Content/...` (files 313320);
 * the sibling `OneDrive` node (320001) is an empty redirect. `range(date:...)` does NOT
 * match files (no `date` meta) — the date window is therefore applied in code against
 * each entry's `updated` (the time the backup registered the item's change; for a
 * tombstone, its deletion), which is also what the KART ticket specifies.
 * ---------------------------------------------------------------------------
 */

/** Every per-account subtree lives directly under this path on an o365-admin connector. */
export const M365_USERS_ROOT = '/Users';

/** The user-node type under `/Users`. */
export const M365_USER_UDT = UDTO365.ModernUser;

/** Indexed meta key holding the userPrincipalName — exact and case-sensitive. */
export const M365_UPN_META_KEY = 'upn';

/** Mail folders live under this child of the user node. */
export const M365_OUTLOOK_NODE = 'Outlook';

/** A filtered mailbox restore without a folder deliberately sweeps ONLY this folder. */
export const M365_MAILBOX_DEFAULT_FOLDER = 'Inbox';

/** OneDrive data root under the user node (`OneDrive` itself is an empty redirect). */
export const M365_ONEDRIVE_NODE = 'OneDriveSP';

/** Document libraries container inside `OneDriveSP`. */
export const M365_DOCLIBS_NODE = 'DocLibs';

/** Real library content sits under `<Library>/Content`; siblings hold permissions. */
export const M365_DOCLIB_CONTENT_NODE = 'Content';

/**
 * Node types a filtered OneDrive restore may select. Everything else under DocLibs
 * (permission scopes, per-file property/system nodes) is dropped from matches — those
 * restore implicitly with their item, never on their own.
 */
export const M365_ONEDRIVE_RESTORABLE_UDTS: readonly number[] = [
    UDTO365.MSGDocLib,
    UDTO365.MSGDocLibContentFolder,
    UDTO365.MSGDocLibFolder,
    UDTO365.MSGDocLibFile,
    UDTO365.MSGDocLibNotebook
];

/** One bsearch page while sweeping filtered matches. */
export const M365_FILTERED_PAGE_SIZE = 500;

/** Runaway-page cap (KART's searchItems has the same guard): refuse, never truncate. */
export const M365_FILTERED_MAX_PAGES = 10;

/** Hard cap on items one filtered call may restore — beyond this, narrow the filter. */
export const M365_FILTERED_MAX_ITEMS = 500;

/** Size/count caps splitting one snapshot's matches into multiple restore jobs. */
export const M365_FILTERED_JOB_MAX_ITEMS = 100;
export const M365_FILTERED_JOB_MAX_BYTES = 10 * 1024 * 1024 * 1024;
