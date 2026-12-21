/**
 * Splits a restore path list into batches so no single `srestore` job body grows past a
 * safety cap. Ported from the KART MCP server (BOHR/bohr,
 * `tools/restore/restore-batch.helper.ts`).
 *
 * KART builds its job XML by string concatenation and can measure the exact per-path
 * cost. Here the body is serialized from a JS object by fast-xml-parser's `XMLBuilder`
 * (see `helpers/xml-helper.ts`), so the batcher works on an **estimate** of the
 * serialized size. The estimate is deliberately an upper bound — it must never
 * undercount, or a batch could slip over the cap.
 */
import { escapeXMLChars } from '../../helpers/xml-helper.js';

/**
 * Cap on the serialized bytes of a single restore job body — 8 MiB, the backend's limit
 * for one job request. Selections whose paths would exceed it are split into several jobs.
 */
export const MAX_JOB_XML_BYTES = 8 * 1024 * 1024;

/**
 * Bytes `XMLBuilder` emits around one path value, i.e. the `<Path></Path>` tag pair
 * (`<Path>` = 6 bytes, `</Path>` = 7). Verified against real `XMLBuilder` output: for a
 * single-character path the emitted `<Path>x</Path>` is exactly 14 bytes.
 */
export const PATH_TAG_OVERHEAD_BYTES = 13;

/**
 * Conservative default for everything in the job body that is not a `<Path>` entry:
 * description, comment, snapshot id, `<Mode>`, connector-specific rule nodes and the
 * `<RestorePaths>` wrapper. `restoreSnapshotItems` measures the real envelope of the
 * body it is about to send and passes that instead (see `batchPathsForRestore`'s
 * `reservedBytes`); this constant is only the standalone fallback.
 */
export const JOB_ENVELOPE_OVERHEAD_BYTES = 2048;

/**
 * Upper bound on the bytes one path contributes to the job XML: the fixed tag overhead
 * plus the XML-escaped, UTF-8 byte length of the path.
 *
 * `escapeXMLChars` escapes a superset of what `XMLBuilder` emits (it also escapes the
 * backtick, and uses entities at least as long), and byte length — not `String.length` —
 * accounts for multi-byte characters. The result is therefore exact for ordinary paths
 * and only ever over-counts, which is what keeps a batch safely under the cap.
 */
export const estimatePathXmlBytes = (path: string): number =>
    PATH_TAG_OVERHEAD_BYTES + Buffer.byteLength(escapeXMLChars(path), 'utf8');

/**
 * Splits `paths` into batches whose estimated job XML stays under `MAX_JOB_XML_BYTES`.
 *
 * Guarantees:
 *  - order is preserved and nothing is ever dropped — the concatenation of the returned
 *    batches equals the input;
 *  - a single path whose own estimate exceeds the budget is emitted as its own one-item
 *    batch (the backend gets one oversized job rather than silent data loss), and the
 *    loop still terminates;
 *  - an empty input yields an empty list of batches.
 *
 * `reservedBytes` is subtracted from the cap to leave room for the job envelope; callers
 * that know the real envelope size should pass it so the estimate tracks the actual body.
 */
export const batchPathsForRestore = (
    paths: string[],
    reservedBytes: number = JOB_ENVELOPE_OVERHEAD_BYTES
): string[][] => {
    const budget = MAX_JOB_XML_BYTES - reservedBytes;
    const batches: string[][] = [];
    let current: string[] = [];
    let currentBytes = 0;

    const flush = () => {
        if (current.length) {
            batches.push(current);
            current = [];
            currentBytes = 0;
        }
    };

    for (const path of paths) {
        const pathBytes = estimatePathXmlBytes(path);

        // A path that cannot fit even in an otherwise-empty batch gets a job to itself.
        if (pathBytes > budget) {
            flush();
            batches.push([path]);
            continue;
        }

        // Adding this path would overflow the current batch — start a new one.
        if (current.length && currentBytes + pathBytes > budget) {
            flush();
        }

        current.push(path);
        currentBytes += pathBytes;
    }

    flush();

    return batches;
};
