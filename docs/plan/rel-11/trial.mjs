import assert from 'node:assert/strict';
import { isolated, item, rowId } from './fixture.mjs';

async function once({ project, resource, request }, route, limit, n) {
  if (route === 'list') {
    const result = await request('?limit=' + limit, { scans: Array(limit).fill('Repair ticket') });
    const { nextCursor } = result.data;
    assert.ok(typeof nextCursor === 'string' && nextCursor.length);
    assert.deepEqual(result.data, { items: Array.from({ length: limit }, (_, i) => item(project, i)), nextCursor });
    return result;
  }
  if (route === 'detail') {
    const result = await request('/' + rowId(0), { scans: ['Repair ticket'], etag: 1 });
    assert.deepEqual(result.data, item(project, 0));
    return result;
  }
  const text = n % 2 ? 'Repair complete' : 'Repair ticket';
  const operationId = 'op-' + n;
  const result = await request('/' + rowId(1), { scans: [text], etag: n + 1,
    body: { operationId, expectedVersion: String(n), patch: { [project ? 'name' : 'title']: text } } });
  const { committedAt } = result.data.receipt;
  assert.equal(new Date(committedAt).toISOString(), committedAt);
  assert.deepEqual(result.data, { item: item(project, 1, text), receipt: {
    operationId, resourceType: resource, resourceId: rowId(1), purpose: resource.toLowerCase() + '.update',
    resourceVersion: String(n + 1), status: 'committed', committedAt,
  } });
  return result;
}

export async function parity(services) {
  for (const [arm, resource] of [['A','Ticket'], ['D','Ticket'], ['live','Project']]) {
    console.log('Checking', arm, resource);
    await isolated(arm, resource, services, async f => {
      const { request, project } = f;
      await request('/r00', { status: 401, reject: true, scans: [] });
      for (const i of [21,22,23]) await request('/' + rowId(i), { status: 404, scans: [] });
      const page = await once(f, 'list', 20);
      const rest = await request('?limit=20&cursor=' + encodeURIComponent(page.data.nextCursor), { scans: ['Repair ticket'] });
      assert.deepEqual(rest.data, { items: [item(project, 20)] });
      await once(f, 'list', 10);
      await once(f, 'detail');
      await once(f, 'patch', 1, 1);
      await once(f, 'patch', 1, 2);
      await f.audit({ reads: 1, lists: 3, deniedReads: 3, writes: 2, cursors: 2 });
    });
  }
}

export function schedule() {
  const rows = [];
  const add = (pair, arm, resource) => {
    for (const route of ['list', 'detail', 'patch']) rows.push({ pair, arm, resource, route });
  };
  for (const [pair, order] of ['AD','AD','DA','AD'].entries()) {
    for (const arm of order) add(pair, arm, 'Ticket');
  }
  for (let pair = 1; pair <= 3; pair++) for (const resource of ['Ticket','Project']) add(pair, 'live', resource);
  return rows;
}

export async function measure(spec, services, save) {
  const { arm, resource, route } = spec;
  const live = arm === 'live';
  const [warmup, attempts, limit] = live ? [3,25,10] : [30,300,20];
  const row = { ...spec, warmup, attempts, audits: 0, analyzer: 0, realPresidio: true,
    errors: [], ms: [], dlpMs: [], inspections: [] };
  try {
    await isolated(arm, resource, services, async f => {
      for (let i = 1; i <= warmup + attempts; i++) {
        const r = await once(f, route, limit, i);
        row.analyzer += r.analyzer;
        row.inspections.push(r.durations);
        if (i > warmup) {
          row.ms.push(r.ms);
          row.dlpMs.push(r.dlpMs);
        }
      }
      const field = { list: 'lists', detail: 'reads', patch: 'writes' }[route];
      Object.assign(row, await f.audit({ [field]: warmup + attempts }));
    });
  } catch (error) {
    row.errors.push('series_failed');
    throw error;
  } finally { save(row); }
}
