import type { ToolSet } from 'ai';
import { z } from 'zod';
import { waitForApproval } from '../agent/hitl';
import type { ApprovalCallback } from './types';

const PREFIX = 'talonpress_';

/** Tools with no `action` field that are available without `enableDangerousTools`. */
const SAFE_TOOLS = new Set([
  'talonpress_publish',
  'talonpress_list_packages',
  'talonpress_get_package_status',
  'talonpress_update_visibility',
  'talonpress_renew_token',
  'talonpress_set_listing',
]);

/** Read-only actions of the tools that take an `action`. */
const SAFE_ACTIONS: Record<string, readonly string[]> = {
  talonpress_manage_server: ['status'],
  talonpress_manage_storage: ['status', 'overview'],
  talonpress_manage_database: ['query', 'schema', 'integrity'],
  talonpress_manage_migrations: ['history', 'validate'],
  talonpress_manage_backups: ['backups', 'verify'],
  talonpress_manage_files: ['list', 'read', 'stat'],
};

export interface TalonpressPolicy {
  /** `tools.talonpress.enableDangerousTools`. */
  enableDangerousTools: boolean;
  /** `tools.dangerousTools`: prefixed (`talonpress_publish`) or bare (`publish`) names. */
  dangerousTools: Set<string>;
  sendApprovalRequest?: ApprovalCallback;
}

function isSafeAction(name: string, input: unknown): boolean {
  const action = (input as { action?: unknown } | null)?.action;
  return typeof action === 'string' && (SAFE_ACTIONS[name]?.includes(action) ?? false);
}

/** The tool with its `action` limited to the safe ones, or null when it has none. */
function readOnlyTool(name: string, toolDef: ToolSet[string]): ToolSet[string] | null {
  const schema = toolDef.inputSchema;
  if (!SAFE_ACTIONS[name] || !(schema instanceof z.ZodObject)) return null;
  const actionSchema: unknown = schema.shape.action;
  if (!(actionSchema instanceof z.ZodEnum)) return null;
  const actions = actionSchema.options.map(String).filter((action) => isSafeAction(name, { action }));
  if (actions.length === 0) return null;

  const execute = toolDef.execute;
  return {
    ...toolDef,
    description: `${toolDef.description ?? ''} Only these actions are enabled here: ${actions.join(', ')}.`.trim(),
    inputSchema: schema.extend({ action: z.enum(actions) }),
    execute: execute && (async (input: unknown, options: Parameters<typeof execute>[1]) => {
      if (!isSafeAction(name, input)) {
        return `Error: this action of "${name}" is disabled. It needs tools.talonpress.enableDangerousTools.`;
      }
      return execute(input, options);
    }),
  } as ToolSet[string];
}

function withApproval(name: string, toolDef: ToolSet[string], send: ApprovalCallback): ToolSet[string] {
  const execute = toolDef.execute;
  if (!execute) return toolDef;
  return {
    ...toolDef,
    execute: async (input: unknown, options: Parameters<typeof execute>[1]) => {
      if (!isSafeAction(name, input)) {
        const approvalId = crypto.randomUUID();
        await send(approvalId, name, input);
        const outcome = await waitForApproval(approvalId);
        if (outcome === 'timeout') {
          return `Error: approval request for action "${name}" timed out — the user did not respond in time. You may ask them to retry.`;
        }
        if (outcome !== 'approved') return `Error: action "${name}" was denied by the user.`;
      }
      return execute(input, options);
    },
  } as ToolSet[string];
}

/**
 * Decide which TalonPress tools an agent gets, and which of them ask first.
 *
 * 1. Without `enableDangerousTools`, only the safe tools and the read-only actions of the others
 *    are offered. The lists name what is safe, so a tool or action added by a later
 *    `@talonpress/mcp-tools` stays off until it is listed here or the option is set.
 * 2. A tool in `tools.dangerousTools` then asks for approval, except for read-only actions.
 */
export function applyTalonpressPolicy(tools: ToolSet, policy: TalonpressPolicy): ToolSet {
  const result: ToolSet = {};
  for (const [name, original] of Object.entries(tools)) {
    const toolDef = policy.enableDangerousTools || SAFE_TOOLS.has(name) ? original : readOnlyTool(name, original);
    if (!toolDef) continue;
    const bareName = name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name;
    const asks = policy.dangerousTools.has(name) || policy.dangerousTools.has(bareName);
    result[name] = asks && policy.sendApprovalRequest
      ? withApproval(name, toolDef, policy.sendApprovalRequest)
      : toolDef;
  }
  return result;
}
