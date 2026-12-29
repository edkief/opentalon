/**
 * TalonPress tool policy: `tools.talonpress.enableDangerousTools` and `tools.dangerousTools`.
 * Runs against the installed @talonpress/mcp-tools; its client is lazy, so nothing connects.
 * That package only has an ESM export, which tsx can't load through a static import here, so it is
 * imported dynamically and src/lib/tools/talonpress.ts is checked as source.
 *
 * Run: pnpm test:talonpress-tools
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { ToolSet } from 'ai';
import { z } from 'zod';
import { ConfigSchema } from '../src/lib/config/schema';
import { resolveApproval } from '../src/lib/agent/hitl';
import { applyTalonpressPolicy, type TalonpressPolicy } from '../src/lib/tools/talonpress-policy';

let getLibraryTools: typeof import('@talonpress/mcp-tools').getTalonpressTools;
const calls: string[] = [];
/** The library's tools with `execute` replaced by a recorder. */
function fakeTools(): ToolSet {
  const tools = getLibraryTools({ url: 'http://127.0.0.1:1/mcp' });
  return Object.fromEntries(Object.entries(tools).map(([name, def]) => [name, {
    ...def,
    execute: async (input: { action?: string }) => {
      calls.push(input.action ? `${name}:${input.action}` : name);
      return 'ran';
    },
  } as ToolSet[string]]));
}
const policy = (p: Partial<TalonpressPolicy> = {}): TalonpressPolicy =>
  ({ enableDangerousTools: false, dangerousTools: new Set(), ...p });
const run = (tools: ToolSet, name: string, input: unknown) =>
  tools[name].execute!(input as never, { toolCallId: 't', messages: [] });
const accepts = (tools: ToolSet, name: string, input: unknown) =>
  (tools[name].inputSchema as z.ZodType).safeParse(input).success;
const actionsOf = (tools: ToolSet, name: string) =>
  ((tools[name].inputSchema as z.ZodObject).shape.action as unknown as z.ZodEnum).options;

async function test(name: string, fn: () => void | Promise<void>) {
  calls.length = 0;
  await fn();
  console.log(`  ✓ ${name}`);
}

async function main() {
  ({ getTalonpressTools: getLibraryTools } = await import('@talonpress/mcp-tools'));

  await test('off: destructive tools are absent, multi-action tools are read-only', () => {
    const tools = applyTalonpressPolicy(fakeTools(), policy());
    assert.deepEqual(Object.keys(tools).sort(), [
      'talonpress_get_package_status', 'talonpress_list_packages', 'talonpress_manage_backups',
      'talonpress_manage_database', 'talonpress_manage_files', 'talonpress_manage_migrations',
      'talonpress_manage_server', 'talonpress_manage_storage', 'talonpress_publish',
      'talonpress_renew_token', 'talonpress_set_listing', 'talonpress_update_visibility',
    ]);
    assert.deepEqual(actionsOf(tools, 'talonpress_manage_database'), ['query', 'schema', 'integrity']);
    assert.deepEqual(actionsOf(tools, 'talonpress_manage_server'), ['status']);
    assert.ok(accepts(tools, 'talonpress_manage_database', { package_id: 'p', action: 'query', sql: 'select 1' }));
    assert.ok(!accepts(tools, 'talonpress_manage_database', { package_id: 'p', action: 'execute', sql: 'drop' }));
  });

  await test('off: execute refuses a dangerous action even past the schema', async () => {
    const tools = applyTalonpressPolicy(fakeTools(), policy());
    assert.match(String(await run(tools, 'talonpress_manage_storage', { package_id: 'p', action: 'purge' })), /disabled/);
    assert.equal(await run(tools, 'talonpress_manage_storage', { package_id: 'p', action: 'status' }), 'ran');
    assert.deepEqual(calls, ['talonpress_manage_storage:status']);
  });

  await test('off: a tool the policy does not know stays off', () => {
    const tools = { ...fakeTools(), talonpress_new_thing: fakeTools().talonpress_publish };
    assert.ok(!('talonpress_new_thing' in applyTalonpressPolicy(tools, policy())));
    assert.ok('talonpress_new_thing' in applyTalonpressPolicy(tools, policy({ enableDangerousTools: true })));
  });

  await test('on: every library tool is there, unchanged', () => {
    const tools = fakeTools();
    assert.deepEqual(applyTalonpressPolicy(tools, policy({ enableDangerousTools: true })), tools);
  });

  for (const listed of ['talonpress_manage_database', 'manage_database']) {
    await test(`dangerousTools ["${listed}"]: writes ask, reads and other tools do not`, async () => {
      const asked: string[] = [];
      let approve = false;
      const tools = applyTalonpressPolicy(fakeTools(), policy({
        enableDangerousTools: true,
        dangerousTools: new Set([listed]),
        sendApprovalRequest: async (id, name) => {
          asked.push(name);
          setImmediate(() => resolveApproval(id, approve));
        },
      }));
      const write = { package_id: 'p', action: 'execute', sql: 'x' };
      assert.match(String(await run(tools, 'talonpress_manage_database', write)), /denied/);
      assert.deepEqual(calls, []);
      approve = true;
      assert.equal(await run(tools, 'talonpress_manage_database', write), 'ran');
      await run(tools, 'talonpress_manage_database', { package_id: 'p', action: 'query', sql: 'x' });
      await run(tools, 'talonpress_delete_package', { package_id: 'p' });
      assert.deepEqual(asked, ['talonpress_manage_database', 'talonpress_manage_database']);
      assert.equal(calls.length, 3);
    });
  }

  await test('a listed safe tool asks without the opt-in too', async () => {
    let asked = 0;
    const tools = applyTalonpressPolicy(fakeTools(), policy({
      dangerousTools: new Set(['publish']),
      sendApprovalRequest: async (id) => { asked++; setImmediate(() => resolveApproval(id, false)); },
    }));
    assert.match(String(await run(tools, 'talonpress_publish', {})), /denied/);
    assert.equal(asked, 1);
  });

  await test('config: the option is accepted and wired into the agent tools', () => {
    const parsed = ConfigSchema.parse({ tools: { talonpress: { url: 'http://x', enableDangerousTools: true } } });
    assert.equal(parsed.tools?.talonpress?.enableDangerousTools, true);
    const read = (file: string) => fs.readFileSync(path.join(__dirname, '../src/lib/tools', file), 'utf8');
    const source = read('talonpress.ts');
    assert.match(source, /return applyTalonpressPolicy\(_getTalonpressTools\(/);
    assert.match(source, /enableDangerousTools: cfg\.enableDangerousTools \?\? false/);
    assert.match(source, /dangerousTools: getDangerousToolNames\(\)/);
    assert.match(source, /sendApprovalRequest: opts\?\.sendApprovalRequest/);
    assert.match(read('built-in.ts'), /talonpress: \(opts\) => getTalonpressTools\(opts\)/);
  });

  console.log('\nAll TalonPress tool policy tests passed.');
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
