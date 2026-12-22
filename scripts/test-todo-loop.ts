/**
 * Regression checks for the todo_update loop fix (#55).
 *
 * Two independent conditions let a weaker model loop forever on the same
 * `todo_update` call, and this covers both:
 *   1. the state shown to the model (Active Todos) was a turn-start snapshot that
 *      never refreshed during the multi-step loop, so it contradicted the tool
 *      history it was sitting next to;
 *   2. `todo_update` was a silent idempotent no-op — same input, byte-identical
 *      output, no signal that nothing had happened.
 *
 * Run with: pnpm test:todo-loop
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelMessage } from 'ai';
import { buildVolatileSystem, openTurnState, withTurnState } from '../src/lib/agent/volatile-system';
import { createTurnNotes } from '../src/lib/agent/turn-notes';
import { todoManager } from '../src/lib/agent/todo-manager';
import { getTodoTools } from '../src/lib/tools/todos';
import { configManager } from '../src/lib/config/config-manager';

// getWorkspaceDir() resolves config-then-env at call time, so pointing both at
// a scratch dir keeps the checks off the real workspace's todo files.
const WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-loop-'));
process.env.AGENT_WORKSPACE = WORKSPACE;
const cfg = configManager.get();
cfg.tools = { ...(cfg.tools ?? {}), agentWorkspace: WORKSPACE };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

let failed = 0;
function ok(label: string, condition: boolean): void {
  if (condition) {
    console.log(`  ✓ ${label}`);
    return;
  }
  failed += 1;
  console.error(`  ✗ ${label}`);
}

const SCOPE = 'test-chat';
const tools = getTodoTools({ todoScopeId: SCOPE });

// The AI SDK types execute() loosely; these helpers keep the calls readable.
type Exec = (input: unknown, opts: unknown) => Promise<string>;
const call = (name: string, input: unknown) =>
  (tools[name].execute as unknown as Exec)(input, {});

async function main(): Promise<void> {
  console.log('\n[1] todo_update reports a no-op instead of repeating "Task updated."');

  await call('todo_create', { goal: 'Ship the fix', todos: ['first task', 'second task'] });
  const created = todoManager.load(SCOPE)!;
  const firstId = created.todos[0].id.slice(0, 8);

  const realUpdate = await call('todo_update', { id: firstId, done: true });
  ok('a real change still reports "Task updated."', realUpdate.startsWith('Task updated.'));
  ok('the change is persisted', todoManager.load(SCOPE)!.todos[0].done === true);

  const savedAt = todoManager.load(SCOPE)!.updatedAt;
  const repeat = await call('todo_update', { id: firstId, done: true });
  ok('re-marking a done task does NOT report "Task updated."', !repeat.startsWith('Task updated.'));
  ok('the no-op is named as such', repeat.includes('No change:'));
  ok('the response tells the model to stop repeating', repeat.includes('Do not repeat this call'));
  ok('the response names the next action', repeat.includes('still pending'));
  ok('a real update and a no-op produce different output', realUpdate !== repeat);
  ok('the no-op does not rewrite updatedAt', todoManager.load(SCOPE)!.updatedAt === savedAt);

  console.log('\n[2] The no-op response steers to todo_clear once nothing is pending');

  const secondId = created.todos[1].id.slice(0, 8);
  await call('todo_update', { id: secondId, done: true });
  const allDone = await call('todo_update', { id: secondId, done: true });
  ok('suggests todo_clear when every item is done', allDone.includes('todo_clear'));
  ok('does not claim items are pending', !allDone.includes('still pending'));

  console.log('\n[3] Real edits are still detected as changes, not swallowed as no-ops');

  const retext = await call('todo_update', { id: secondId, done: true, text: 'renamed task' });
  ok('a text change on an already-done task is a real update', retext.startsWith('Task updated.'));
  ok('the new text is persisted', todoManager.load(SCOPE)!.todos[1].text === 'renamed task');

  const undone = await call('todo_update', { id: secondId, done: false, waiting_on_job_id: 'job-1234abcd' });
  ok('un-marking + delegating is a real update', undone.startsWith('Task updated.'));
  const relink = await call('todo_update', { id: secondId, done: false, waiting_on_job_id: 'job-1234abcd' });
  ok('re-linking the same job is a no-op', relink.includes('No change:'));

  console.log('\n[4] The model is shown every change, in a note at the end');

  todoManager.save(SCOPE, {
    goal: 'Ship the fix',
    todos: [{ id: 'aaaaaaaa-0000-0000-0000-000000000000', text: 'pending item', done: false }],
  });

  const stable: ModelMessage = { role: 'system', content: 'STABLE BLOCK' };
  const state = await openTurnState(SCOPE);
  const messages = [stable, ...withTurnState([{ role: 'user', content: 'do the thing' }], state.block)];
  ok('the turn starts with the item pending', String(messages[1].content).includes('- [ ] pending item'));
  ok('the user\'s text comes last, after the state', String(messages[1].content).endsWith('[End of current state]\n\ndo the thing'));

  const notes = createTurnNotes([state.notes()]);
  ok('no note while nothing has changed', (await notes.apply(messages)) === undefined);

  // The model marks the item done mid-turn.
  const list = todoManager.load(SCOPE)!;
  list.todos[0].done = true;
  todoManager.save(SCOPE, list);

  const step1: ModelMessage[] = [...messages, { role: 'assistant', content: 'done with it' }];
  const noted = await notes.apply(step1);
  const lastText = (msgs?: ModelMessage[]) => String(msgs?.at(-1)?.content);
  ok('a note is added at the end', noted?.length === step1.length + 1 && noted.at(-1)?.role === 'user');
  ok('it shows the item as done', lastText(noted).includes('- [x] pending item') && !lastText(noted).includes('- [ ] pending item'));
  ok('it says it replaces the earlier lists', lastText(noted).includes('replaces every earlier state note and todo list'));
  ok('it says it is not from the user', lastText(noted).includes('not written by the user'));

  // Several changes later the newest note must still be the last thing read.
  const list2 = todoManager.load(SCOPE)!;
  list2.todos.push({ id: 'bbbbbbbb-0000-0000-0000-000000000000', text: 'added mid-turn', done: false });
  todoManager.save(SCOPE, list2);
  const step2: ModelMessage[] = [...step1, { role: 'assistant', content: 'adding one' }];
  const noted2 = await notes.apply(step2);
  ok('a later change adds a second note, at the end', lastText(noted2).includes('added mid-turn'));

  todoManager.clear(SCOPE);
  const noted3 = await notes.apply([...step2, { role: 'assistant', content: 'cleared' }]);
  ok('a cleared list is said outright, or the old one would stand', lastText(noted3).includes('## Active Todos\n(none)'));
  ok('every note is kept', noted3?.filter((m) => String(m.content).includes('replaces every earlier')).length === 3);

  console.log('\n[5] The generation call sites wire the notes in');

  const EXECUTOR_SOURCE = fs.readFileSync(path.join(ROOT, 'src/lib/agent/llm-executor.ts'), 'utf8');
  ok('main turn prepareStep applies them', /prepareStep: async \(\{ messages \}[\s\S]{0,400}turnNotes\.apply\(messages\)/.test(EXECUTOR_SOURCE));
  ok('finalise turn applies its own', /finaliseNotes = createTurnNotes\(\[turnState\.notes\(\)\]\)[\s\S]{0,500}finaliseNotes\.apply\(messages\)/.test(EXECUTOR_SOURCE));
  ok('todo-check renders the state anew', EXECUTOR_SOURCE.includes('const todoCheckVolatile = await buildVolatileSystem(chatId, { runScopeId })'));
  ok('todo-check takes the user message without the turn-start state', EXECUTOR_SOURCE.includes("const lastUserMessage = mappedMessages.findLast((m) => m.role === 'user')"));

  console.log('\n[6] A specialist sees its own todos, never its supervisor\'s');

  // A background specialist runs with the supervisor's chatId. Its volatile
  // block used to render the chat's todo list and running jobs, so it adopted
  // the supervisor's plan and awaited its own job id.
  const SPECIALIST = 'specialist-1234';
  todoManager.save(SCOPE, {
    goal: 'Supervisor plan',
    todos: [{ id: 'cccccccc-0000-0000-0000-000000000000', text: 'supervisor item [delegated to background job 1234]', done: false }],
  });
  todoManager.save(SPECIALIST, {
    goal: 'Specialist plan',
    todos: [{ id: 'dddddddd-0000-0000-0000-000000000000', text: 'specialist item', done: false }],
  });
  const specialistBlock = await buildVolatileSystem(SCOPE, { specialistId: SPECIALIST });
  ok('the specialist block shows its own list', specialistBlock.includes('specialist item'));
  ok('the specialist block hides the supervisor\'s list', !specialistBlock.includes('supervisor item'));
  ok('the specialist block still carries the clock', specialistBlock.includes('## Current date & time'));
  const supervisorBlock = await buildVolatileSystem(SCOPE);
  ok('the supervisor block is unchanged', supervisorBlock.includes('supervisor item') && !supervisorBlock.includes('specialist item'));
  const VOLATILE_SOURCE = fs.readFileSync(path.join(ROOT, 'src/lib/agent/volatile-system.ts'), 'utf8');
  ok('the running-jobs list is skipped for a specialist', VOLATILE_SOURCE.includes('if (chatId && !scope.specialistId)'));
  ok('the executor scopes the turn state to the specialist and the run',
    /openTurnState\(chatId, \{\s*specialistId: statelessSpecialist \? specialistId : undefined,\s*runScopeId,/.test(EXECUTOR_SOURCE));
  ok('a specialist run skips the chat-scoped todo-check', EXECUTOR_SOURCE.includes('if (chatId && !specialistId && !effectiveAbortSignal?.aborted'));

  console.log('\n[7] A scheduled run and the conversation never share a list (#105)');

  const RUN = 'run-5678';
  const runTools = getTodoTools({ chatId: SCOPE, todoScopeId: RUN });
  const callRun = (name: string, input: unknown) => (runTools[name].execute as unknown as Exec)(input, {});
  const last = (msgs: ModelMessage[] | undefined) => String(msgs?.at(-1)?.content);

  await call('todo_create', { goal: 'User plan', todos: ['user item'] });
  const userState = await openTurnState(SCOPE);
  const runState = await openTurnState(SCOPE, { runScopeId: RUN });
  ok('a run starts without the conversation\'s list', !runState.block.includes('user item'));

  // The incident: the scheduled run creates its list while the user turn runs.
  await callRun('todo_create', { goal: 'Scheduled plan', todos: ['scheduled item'] });
  ok('the run\'s todo_create leaves the conversation\'s list alone', todoManager.load(SCOPE)?.goal === 'User plan');
  await call('todo_add', { todos: ['second user item'] });
  const userStep = last(await createTurnNotes([userState.notes()]).apply([stable]));
  ok('the user turn\'s next step shows its own list only', userStep.includes('second user item') && !userStep.includes('scheduled item'));
  const runStep = last(await createTurnNotes([runState.notes()]).apply([stable]));
  ok('the run\'s next step shows its own list only', runStep.includes('scheduled item') && !runStep.includes('user item'));

  todoManager.move(RUN, 'run-resumed');
  ok('a resumed run takes the stopped run\'s list over', todoManager.load('run-resumed')?.goal === 'Scheduled plan' && todoManager.load(RUN) === null);
  todoManager.move('no-such-run', 'run-resumed');
  ok('moving a missing list changes nothing', todoManager.load('run-resumed')?.goal === 'Scheduled plan');
  await callRun('todo_clear', {});
  ok('the run\'s todo_clear leaves the conversation\'s list alone', todoManager.load(SCOPE)?.goal === 'User plan');

  ok('the job list is scoped to the run', VOLATILE_SOURCE.includes('getRunningJobsForChat(chatId, scope.runScopeId)'));
  ok('the todo-check reads the run\'s list and jobs', EXECUTOR_SOURCE.includes('todoManager.load(runScopeId ?? chatId)')
    && EXECUTOR_SOURCE.includes('getRunningJobsForChat(chatId, runScopeId)'));
  const SCHEDULED_SOURCE = fs.readFileSync(path.join(ROOT, 'src/lib/telegram/scheduled-task.ts'), 'utf8');
  ok('scheduled and heartbeat runs get a scope; synthesis and specialists don\'t',
    SCHEDULED_SOURCE.includes('const ownRunScopeId = !specialistId && !isSynthesisTurn ? crypto.randomUUID() : undefined;'));
  ok('their todo tools use it', SCHEDULED_SOURCE.includes('todoScopeId: specialistId ?? ownRunScopeId'));
  ok('so do the executor and the jobs they spawn', /orchestrationRunId: runId,\s*runScopeId,/.test(SCHEDULED_SOURCE)
    && SCHEDULED_SOURCE.includes('sendApprovalRequest, runScopeId)'));
  ok('the list goes with the run unless it can be resumed', SCHEDULED_SOURCE.includes('if (ownRunScopeId && !keepTodos) todoManager.clear(ownRunScopeId)')
    && /if \(runId\) \{\s*keepTodos = true;/.test(SCHEDULED_SOURCE));

  console.log('\n[todo items] todo_create / todo_add accept {text} objects (#89)');
  type Schema = { safeParse: (v: unknown) => { success: boolean; data?: unknown; error?: { issues: { message: string }[] } } };
  const parse = (name: string, input: unknown) => (tools[name].inputSchema as unknown as Schema).safeParse(input);
  const objectCreate = parse('todo_create', { goal: 'g', todos: [{ text: 'a' }, { type: 'todo', text: 'b' }, 'c'] });
  ok('todo_create accepts {text}, {type,text} and string items', objectCreate.success);
  await call('todo_create', objectCreate.data);
  ok('object items become their text', todoManager.load(SCOPE)!.todos.map((t) => t.text).join('|') === 'a|b|c');
  const objectAdd = parse('todo_add', { todos: [{ text: 'd', priority: 'high' }] });
  ok('todo_add accepts the same shapes', objectAdd.success);
  await call('todo_add', objectAdd.data);
  ok('todo_add appends the object item\'s text', todoManager.load(SCOPE)!.todos.at(-1)?.text === 'd');
  ok('string items still work', parse('todo_add', { todos: ['plain'] }).success);
  const noText = parse('todo_create', { goal: 'g', todos: [{ title: 'x' }] });
  ok('an item without text fails with a clear error', !noText.success && /non-empty "text"/.test(noText.error?.issues[0]?.message ?? ''));
  ok('an item with blank text fails', !parse('todo_add', { todos: [{ text: '  ' }] }).success);

  fs.rmSync(WORKSPACE, { recursive: true, force: true });

  if (failed > 0) {
    console.error(`\n${failed} check(s) failed\n`);
    process.exit(1);
  }
  console.log('\nAll checks passed\n');
}

main();
