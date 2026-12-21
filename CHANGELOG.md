# Changelog

All notable changes to Keepit MCP are listed here. The newest version comes first.

## [1.3.0] - 2026-12-21

This release adds restore. Keepit MCP can now restore backed-up data to Microsoft 365, SharePoint, Entra ID and Salesforce, check the result, and cancel running restore jobs. It also adds anomaly monitoring, PST export, display titles and safety annotations for every tool, and a fix for `get_snapshot_range`.

### Restore

- `check_restore_availability` — check whether backed-up items can be restored and whether a restore that covers them is already running
- `restore_snapshot_items` — restore backed-up files, folders or records to the source system, including several items at once and items that were deleted from the source
- `restore_m365_mailbox` — restore a user’s mail filtered by folder, search term, time window or deleted state
- `restore_m365_onedrive_data` — restore a user’s OneDrive files filtered by folder, search term, time window or deleted state
- `restore_sharepoint_site` — restore whole SharePoint sites in place by URL or title, including deleted sites, with a dry-run preview
- `restore_sharepoint_item` — restore individual SharePoint files and items in place by name or URL, with a dry-run preview
- `restore_entra_user` — restore Entra ID users by UPN, or find and restore deleted accounts
- `restore_entra_group` — restore Entra ID groups by name, or find and restore deleted groups
- `restore_sf_files` — restore Salesforce files, optionally assigning an owner and linking them to records
- `search_sf_file_owners` — list or search the Salesforce users who can own restored files
- `analyze_sf_related_records` — count, per object type, the records a Salesforce record restore would add, before you restore
- `check_restore_outcome` — report whether a finished restore job actually restored the items, not only whether the job was marked as failed
- `cancel_job` — cancel a running restore job on a connector

`search_snapshot_data` has a new `includeDeleted` option that returns items deleted from the source system, so you can find them and restore them.

### Monitoring

- `get_monitoring_anomalies_count` — get the number of anomalies detected for each connector over a period of time
- `get_monitoring_anomalies` — list the anomalies detected for a connector over a period of time
- `get_monitoring_anomaly` — get the details of a single anomaly

`get_connector_health` now explains why a connector is unhealthy. Next to the reason code (for example `BADLOGIN` or `QUOTAVIOLATED`) it returns a plain-language description and, where one exists, a link to the help article that explains how to fix it.

### Download

- `get_download_pst_url` — export an Exchange mailbox folder (mail, calendar, contacts, tasks, notes or in-place archive) as a PST file. If the file is not ready yet, the tool starts generating it; call it again later, or use the link Keepit emails when the file is ready.

### Tool titles and annotations

- Every tool now has a short display title, so clients such as Claude Desktop show “Get Keepit cloud connectors” instead of `get_cloud_connectors`. Tool names are unchanged, so existing prompts and integrations keep working.
- Every tool now declares MCP tool annotations: read-only, job-creating, or destructive (changes data in your own tenant). Clients that support annotations, such as Claude Desktop, no longer ask for approval on read-only tools, and still ask before restores and job cancellation.

### Fixes

- Fixed `get_snapshot_range`, which failed for every user with `400 Unexpected API version requested` since a Keepit platform update. It now uses a supported API version and returns the same results as before.

### Documentation

- README.md now lists every tool the server provides.

## [1.2.1] - 2026-09-10

This release fixes tool schema compatibility so strict MCP clients can read them, plus several data type corrections found during testing.

- Fixed JSON Schema compatibility — tools now advertise JSON Schema 2020-12 instead of draft-07, so strict validators (Claude Agent SDK, Cowork) no longer reject them before results reach the model
- Fixed output schema mismatches on get_my_account_info, get_audit_log_history, get_cloud_connectors, and the coverage history tools
- Corrected data types that were returned as the wrong type — job counts, seat usage, and PMC audit log fields were strings where they should be numbers or booleans
- Fixed PMC connector health tools to match the actual API response shape

## [1.2] - 2026-08-14

This release adds 13 new tools across three areas: backup monitoring, snapshot search, and file download.

### Monitoring

- get_backup_coverage_history — get backup coverage history for a single connector over a set period of time
- get_aggregated_backup_coverage_history — get backup coverage history across all connectors of a selected type
- get_backup_summary — get info for a single connector, including size change compared to the previous snapshot, timestamps for partial and complete snapshots, and onboarding state
- get_aggregated_backup_summary — get a backup summary across all connectors of a selected type
- get_connector_rsi_summary — get the count of recurrently skipped items for a single connector based on the latest snapshot
- get_aggregated_rsi_summary — get the count of recurrently skipped items across all connectors, optionally filtered by connector type
- get_jobs_count — get job counts by type and state for a single connector over a defined period of time
- get_aggregated_jobs_count — get job counts by type and state across all connectors of a selected type
- get_aggregated_connector_health — get health status and reasons for all connectors of a selected type

### Search

- search_snapshot_data — find items in a snapshot by keyword, category, MIME type, or email metadata
- get_item_versions_history — list all versions of a file across snapshots within a date range

### Download

- get_download_item_url — generate a valid download URL for a single item
- get_download_zip_url — generate a valid download URL for multiple items as a ZIP archive

## [1.1] - 2026-05-27

Building on the Keepit platform-oriented tools introduced in v1.0, this release adds 11 new partner-centric tools designed especially for MSP partners managing large customer portfolios. Covers eg. seat usage tracking, seat limits, connector health statuses, and audit log details across the full partner portfolio.

## [1.0] - 2026-02-24

Initial release of Keepit MCP Toolbox — a Model Context Protocol server for integrating with Keepit backup and recovery services.
