/**
 * Compaction in Postgres (#110): the swap is all or nothing, compacted messages
 * stay searchable, and the migration hides exactly what was already out of view.
 *
 * Needs a migrated Postgres in DATABASE_URL; skips (exit 0) without one.
 * Fixture rows are deleted at the end.
 *
 * Run with: pnpm test:compaction-db
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

let failed = 0;
function ok(label: string, condition: boolean): void {
  if (condition) return console.log(`  ✓ ${label}`);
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
  const { like, eq } = await import('drizzle-orm');
  const { db, pgClient } = await import('../src/lib/db');
  const { conversations } = await import('../src/lib/db/schema');
  const conv = await import('../src/lib/db/conversation');
  const { searchConversationContent } = await import('../src/lib/db/history-search');

  const base = `test-compaction-${randomUUID()}`;
  const fill = async (chatId: string, n: number) => {
    for (let i = 0; i < n; i++) await conv.addMessage(chatId, chatId, 0, i % 2 ? 'assistant' : 'user', `m${i} ${base}`, 'a', undefined, `${chatId}-${i >> 1}`);
  };
  const text = async (chatId: string) => (await conv.getConversationHistory(chatId, 'a', 100)).map((r) => r.content.split(' ')[0]).join();
  const swap = (chatId: string, rows: Awaited<ReturnType<typeof conv.getRowsToCompact>>) =>
    conv.replaceWithSummary(rows, { chatId, threadId: chatId, agentId: 'a', content: 'SUM', tokens: { inputTokens: 7, model: 'p/m' } });

  try {
    const a = `${base}-a`;
    await fill(a, 8);
    const rows = await conv.getRowsToCompact(a, 'a');
    ok('loads every row, oldest first', rows.map((r) => r.content.split(' ')[0]).join() === 'm0,m1,m2,m3,m4,m5,m6,m7');
    await conv.addMessage(a, a, 0, 'user', 'late', 'a');
    ok('the summary takes the place of the rows it replaced', (await swap(a, rows.slice(0, 6))) && (await text(a)) === 'SUM,m6,m7,late');
    ok('its cost is recorded', (await conv.getRowsToCompact(a, 'a'))[0].inputTokens === 7);
    ok('compacted messages are still found by search', (await searchConversationContent({ query: `m2 ${base}`, chatId: a, limit: 5 })).length === 1);
    ok('replacing them twice does nothing', !(await swap(a, rows.slice(0, 6))) && (await text(a)) === 'SUM,m6,m7,late');
    const all = await conv.getRowsToCompact(a, 'a');
    ok('replacing everything works too', (await swap(a, all)) && (await text(a)) === 'SUM');
    ok('and the message count follows', (await conv.getLastTurnContextSize(a, 'a')).messageCount === 1);

    const b = `${base}-b`;
    await fill(b, 6);
    const old = await conv.getRowsToCompact(b, 'a');
    await conv.clearConversationForAgent(b, 'a');
    ok('after /new, nothing is replaced', !(await swap(b, old)) && (await text(b)) === '');

    let clean = true;
    for (let i = 0; i < 25; i++) {
      const c = `${base}-race-${i}`;
      await fill(c, 4);
      const r = await conv.getRowsToCompact(c, 'a');
      await Promise.all(i % 2 ? [swap(c, r), conv.clearConversationForAgent(c, 'a')] : [conv.clearConversation(c), swap(c, r)]);
      clean &&= (await text(c)) === '';
    }
    ok('/new and a swap at the same moment never leave a summary behind', clean);

    // The migration's UPDATE, against rows as they were before it.
    const m = `${base}-old`;
    const embed = `embed:${base}`;
    await fill(m, 50);
    await fill(embed, 30);
    const sqlFile = fs.readFileSync(path.join(__dirname, '..', 'drizzle/0029_history_compaction.sql'), 'utf8');
    const update = sqlFile.slice(sqlFile.indexOf('UPDATE'));
    // Rolled back, so rows of other chats in this database are not touched.
    let shown: Record<string, string> = {};
    await db.transaction(async (tx) => {
      await tx.execute(update);
      for (const id of [m, embed]) {
        const left = await tx.select().from(conversations).where(eq(conversations.chatId, id)).orderBy(conversations.id);
        shown[id] = left.filter((r) => !r.compacted).map((r) => r.content.split(' ')[0]).join();
      }
      tx.rollback();
    }).catch((err) => { if (!String(err).includes('Rollback')) throw err; });
    ok('migration: an old chat keeps its newest 20 messages', shown[m] === Array.from({ length: 20 }, (_, i) => `m${i + 30}`).join());
    ok('migration: embed chats are left alone', shown[embed].split(',').length === 30);
    shown = {};
  } finally {
    await db.delete(conversations).where(like(conversations.chatId, `%${base}%`));
    await pgClient.end({ timeout: 2 }).catch(() => {});
  }
  console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
