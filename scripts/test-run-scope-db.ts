/**
 * Running jobs are listed per owner (#105): a scheduled run and the
 * conversation it shares a chat with never see each other's specialists.
 *
 * Needs a migrated Postgres in DATABASE_URL; skips (exit 0) without one.
 * Fixture rows are deleted at the end.
 *
 * Run with: pnpm test:run-scope-db
 */
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';

let failed = 0;
function ok(label: string, condition: boolean): void {
  if (condition) {
    console.log(`  ✓ ${label}`);
    return;
  }
  failed += 1;
  console.error(`  ✗ ${label}`);
}

async function reachable(): Promise<boolean> {
  if (!process.env.DATABASE_URL) return false;
  const probe = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 3 });
  try {
    await probe`select 1`;
    return true;
  } catch {
    return false;
  } finally {
    await probe.end({ timeout: 1 }).catch(() => {});
  }
}

async function main(): Promise<void> {
  if (!(await reachable())) {
    console.log('  ⊘ skipped: DATABASE_URL unset or Postgres unreachable');
    process.exit(0);
  }

  const { eq } = await import('drizzle-orm');
  const { db, pgClient } = await import('../src/lib/db');
  const { jobs } = await import('../src/lib/db/schema');
  const { createJob, createResumedJob, getJobById, getRunningJobsForChat } = await import('../src/lib/db/jobs');
  const { buildVolatileSystem } = await import('../src/lib/agent/volatile-system');

  const chatId = `test-run-scope-${randomUUID()}`;
  const run = randomUUID();
  const ids = async (scope?: string) => (await getRunningJobsForChat(chatId, scope)).map((j) => j.id).sort().join();

  try {
    const chatJob = await createJob({ chatId, status: 'running', taskDescription: 'user job' });
    const runJob = await createJob({ chatId, status: 'running', taskDescription: 'scheduled job', runScopeId: run });

    ok('the conversation lists only its own jobs', (await ids()) === chatJob);
    ok('a run lists only its own jobs', (await ids(run)) === runJob);
    ok('another run lists none', (await ids(randomUUID())) === '');

    const userBlock = await buildVolatileSystem(chatId);
    ok('the user turn\'s prompt shows only its own job', userBlock.includes('user job') && !userBlock.includes('scheduled job'));
    const runBlock = await buildVolatileSystem(chatId, { runScopeId: run });
    ok('the run\'s prompt shows only its own job', runBlock.includes('scheduled job') && !runBlock.includes('user job'));

    const resumed = await createResumedJob((await getJobById(runJob))!);
    ok('a resumed job keeps its owner', (await getJobById(resumed))?.runScopeId === run);
  } finally {
    await db.delete(jobs).where(eq(jobs.chatId, chatId));
    await pgClient.end({ timeout: 1 });
  }

  if (failed > 0) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll run-scope DB checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
