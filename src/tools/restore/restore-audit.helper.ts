/**
 * Structured restore auditing. Every restore attempt — scheduled, refused, failed or
 * not-found — leaves exactly one consistently-shaped log line, so a Keepit admin (or an
 * operator reading the server log) can reconstruct who asked for what and how it ended.
 *
 * Adopted from the KART MCP server (`BOHR/bohr`, `helpers/restore-audit.helper.ts`): a
 * fixed field set (`action` / `user` / `source` / `target` / `outcome` / `detail`) is
 * passed to the shared `logger` as a single structured `data` object, at a level chosen
 * by the outcome.
 */
import { logger } from '../../logger/logger.js';

/** How a restore attempt ended. */
export type TRestoreAuditOutcome = 'submitted' | 'refused' | 'failed' | 'not_found';

/** The fixed audit shape — always the same keys, regardless of outcome. */
export interface IRestoreAuditEntry {
    /** The tool that ran, e.g. `restore_snapshot_items`. */
    action: string;
    /** The acting account guid (`authConfig.keepitGuid`). */
    user: string;
    /** Where the data comes from: connector guid/name + snapshot id, as far as resolved. */
    source: string;
    /** Where it goes: restore method / destination, when known. */
    target?: string;
    outcome: TRestoreAuditOutcome;
    /** jobId + item/path count on success; the error message otherwise. */
    detail?: string;
}

/**
 * An error that already knows how it should be audited. Refusals and not-found conditions
 * throw this so the single catch-block audit line can report the right outcome without
 * re-parsing the message; anything else that escapes is audited as `failed`.
 */
export class RestoreAuditError extends Error {
    outcome: TRestoreAuditOutcome;

    constructor(message: string, outcome: TRestoreAuditOutcome) {
        super(message);
        this.name = 'RestoreAuditError';
        this.outcome = outcome;
    }
}

/** Classify a thrown error into an audit outcome — tagged errors keep their own, the rest are failures. */
export const restoreAuditOutcomeOf = (error: unknown): TRestoreAuditOutcome =>
    error instanceof RestoreAuditError ? error.outcome : 'failed';

/**
 * Emit one structured audit line for a restore attempt. `submitted` logs at `info`,
 * `refused`/`not_found` at `warn`, `failed` at `error`; the field set is identical in
 * every case (passed as the logger's `data` argument).
 */
export const logRestoreAudit = (entry: IRestoreAuditEntry): void => {
    const message = `[RESTORE_AUDIT] ${entry.action} ${entry.outcome}`;

    switch (entry.outcome) {
        case 'submitted':
            logger.info(message, entry);
            break;
        case 'refused':
        case 'not_found':
            logger.warn(message, entry);
            break;
        default:
            logger.error(message, entry);
    }
};
