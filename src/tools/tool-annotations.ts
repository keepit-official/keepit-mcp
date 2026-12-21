import type { Tool, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';

/**
 * MCP tool annotations (hints) advertised in `tools/list`. Clients such as the Claude
 * desktop app use `readOnlyHint` to decide whether a tool call needs user approval,
 * so every tool must declare one of the presets below (see DMI-4186).
 *
 * Every tool calls the Keepit API only, but a restore makes Keepit write into the customer's
 * own tenant (Microsoft 365, Salesforce, Entra ID and so on), so the tenant-mutating preset sets
 * `openWorldHint` to true. The other presets stay within Keepit and set it to false.
 */

/** Tool only reads data: GET requests, or PUT/POST requests that carry a filter body. */
export const READ_ONLY_TOOL_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
} as const satisfies ToolAnnotations;

/**
 * Tool creates a server-side job (zip/PST download, analysis) but does not change
 * tenant data. Not read-only, not destructive, and each call creates a new job.
 */
export const JOB_CREATING_TOOL_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false
} as const satisfies ToolAnnotations;

/** Tool writes to, or cancels work against, a live tenant: restores and job cancellation. */
export const TENANT_MUTATING_TOOL_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true
} as const satisfies ToolAnnotations;

/**
 * A tool definition that must carry annotations. Use this instead of the SDK's `Tool`
 * in every `*-tools-definitions.ts` file so a tool added without a preset fails to
 * compile rather than silently shipping unannotated.
 */
export type AnnotatedTool = Tool & { annotations: ToolAnnotations; };
