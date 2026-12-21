import assert from 'node:assert/strict';
import { agent, type Host } from './d07-host.js';
import { corpus, fields, groups, kinds } from './dlp-corpus.js';
import { TICKETS } from './ticket-identities.js';

export async function measureLanguage(host: Host) {
  const { meter, pool, issue, invoke } = host;
  const ticket = TICKETS.alphaA1Read;
  const source = await pool.query<{ description: string; id: string; body: string }>(`
    SELECT t.description, c.id, c.body FROM tickets t
    JOIN ticket_comments c ON c.ticket_id=t.id AND c.tenant_id=t.tenant_id
    WHERE t.id=$1 AND NOT c.is_internal`, [ticket]);
  assert.equal(source.rowCount, 1);
  const original = source.rows[0]!;
  async function setText(description: string, body: string) {
    const result = await pool.query(`
      WITH changed AS (UPDATE tickets SET description=$1 WHERE id=$2 RETURNING id)
      UPDATE ticket_comments SET body=$3 WHERE id=$4 AND ticket_id IN (SELECT id FROM changed)`,
    [description, ticket, body, original.id]);
    assert.equal(result.rowCount, 1);
  }
  meter.capture = true;
  const totals = [];
  try {
    for (const group of groups) for (const kind of kinds) {
      const series = fields.map((field) => ({
        group, kind, field, correct: 0, missed: 0, falsePositives: 0, raw: 0, failed: 0, skipped: 0,
      }));
      const descriptions = corpus(group, kind, 'description');
      const comments = corpus(group, kind, 'comments[].body');
      for (let i = 0; i < 10; i++) {
        await setText(descriptions[i]!.text, comments[i]!.text);
        const res = await invoke('httpRead', await issue(agent));
        if (res.status !== 200) {
          for (const count of series) count.failed++;
          continue;
        }
        const item = JSON.parse(res.text);
        assert.equal(item.comments.length, 1);
        assert.equal(item.comments[0].id, original.id);
        assert.equal(item.comments[0].is_internal, false);
        assert.equal(Object.hasOwn(item, 'internal_note'), false);
        assert.match(item.customer_email, /^.\*{3}@/);
        for (const count of series) {
          const description = count.field === 'description';
          const { text, start, end, label } = (description ? descriptions : comments)[i]!;
          const spans = meter.spans.get(text);
          if (!spans) { count.skipped++; continue; }
          const output: string = description ? item.description : item.comments[0].body;
          const match = spans.some((s) => s.entity_type === kind && s.start === start && s.end === end);
          const extra = spans.length - Number(match);
          count.falsePositives += extra;
          if (!label) {
            if (!extra && output === text) count.correct++;
          } else {
            if (output.includes(label)) count.raw++;
            if (match && !output.includes(label)) count.correct++;
            else count.missed++;
          }
        }
      }
      totals.push(...series);
    }
  } finally {
    meter.capture = false;
    meter.reset();
    await setText(original.description, original.body);
  }
  return totals;
}
