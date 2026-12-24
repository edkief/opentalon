/**
 * Scheduled tasks that stay silent when their task asks for it (#95).
 * scheduled-task.ts needs a bot, a database and a model, so its delivery is
 * checked as source invariants.
 *
 * Run with: pnpm test:scheduled-quiet
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { NO_REPLY } from '../src/lib/agent/no-reply';
import { QUIET_REPLY_RULE, buildScheduledTaskMessage } from '../src/lib/telegram/scheduled-prompt';
import { buildResumeTaskMessage } from '../src/lib/telegram/scheduled-resume';

let failed = 0;
function ok(label: string, condition: boolean): void {
  if (!condition) failed += 1;
  console.log(`  ${condition ? '✓' : '✗'} ${label}`);
}

const TASK = 'Check the backup and only message me if it failed';

console.log('prompt');
{
  const msg = buildScheduledTaskMessage(TASK);
  ok('names the task', msg.startsWith('[Scheduled Task Triggered]') && msg.includes(`Task: ${TASK}`));
  ok('reports back by default', msg.includes('report back to the user') && QUIET_REPLY_RULE.includes('Otherwise always report back'));
  ok('offers the sentinel', QUIET_REPLY_RULE.includes(`reply with exactly ${NO_REPLY} and nothing else`));
  ok('only when the task asks for quiet', QUIET_REPLY_RULE.startsWith('If the task itself says not to message the user'));
  ok('never for a failure', QUIET_REPLY_RULE.includes(`Never reply ${NO_REPLY} when part of the task failed`));
  ok('a new run and a resumed run get the same rule', msg.endsWith(QUIET_REPLY_RULE) && buildResumeTaskMessage(TASK).endsWith(QUIET_REPLY_RULE));
}

const source = readFileSync(path.join(__dirname, '..', 'src/lib/telegram/scheduled-task.ts'), 'utf8');

console.log('delivery');
{
  ok('the run uses the prompt builder', source.includes('taskMessage = buildScheduledTaskMessage(description);'));
  const silent = source.indexOf('if (!isHeartbeat && isNoReply(replyText)) {');
  const header = source.indexOf('⏰ **Scheduled task complete**');
  ok('a silent reply skips the post', silent > 0 && header > silent && /^[^}]*\{[\s\S]*?\} else \{\n\s*await sendToChat/.test(source.slice(silent, header)));
  ok('it does not return early, so history is still written', !/\breturn\b/.test(source.slice(silent, header)) && source.indexOf("'assistant', replyText") > header);
  ok('the run is recorded as complete first', source.lastIndexOf("kind: 'complete'", silent) > source.lastIndexOf('if (hitMaxSteps) {', silent));
  ok('a step-limit stop posts before the sentinel is looked at', source.indexOf('stepLimitNotice(!!runId)') < silent);
  ok('heartbeats keep HEARTBEAT_OK', source.includes("if (isHeartbeat && replyText === 'HEARTBEAT_OK') return;"));
}

console.log('failures');
{
  const start = source.indexOf('const handleError = async');
  const handler = source.slice(start, source.indexOf('\n    };\n', start));
  const scheduled = handler.slice(handler.indexOf('} else if (runId) {'));
  ok('a crashed scheduled run is posted with its error', scheduled.includes('sendToChat(chatId, `❌ Scheduled task failed: ${message}`)'));
  ok('but not a synthesis turn', /if \(!isSynthesisTurn\) \{\n\s*await sendToChat/.test(scheduled));
  ok('nor a heartbeat, which has no run id', source.includes('const recordCronRun = !specialistId && !isHeartbeat;'));
  ok('a failed post does not throw', /Scheduled task failed: \$\{message\}`\)\.catch\(console\.error\)/.test(scheduled));
  ok('setup and model errors both go through it', source.split('await handleError(err);').length === 3);
}

if (failed) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed');
