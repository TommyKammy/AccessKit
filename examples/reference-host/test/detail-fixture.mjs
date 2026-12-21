import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openReadWrite } from '../src/db.mjs';
import { createDetailDatabase } from '../src/ticket-detail/store.mjs';
import { createTicketDetailHost } from '../src/ticket-detail/host.mjs';
import { testIdentity, tokenFor } from './idp.mjs';

export function seed(path) {
  const principal = { kind: 'human', active: true, membershipActive: true, tenantId: 'org-a',
    roles: ['agent'], scopes: ['tickets:read'] };
  createDetailDatabase(path, {
    tenants: { 'org-a': 1, 'org-b': 1 },
    principals: [
      { ...principal, id: 'staff' }, { ...principal, id: 'other' },
      { ...principal, id: 'service', kind: 'service' }, { ...principal, id: 'unscoped', scopes: [] },
      { ...principal, id: 'outsider', tenantId: 'org-b' },
    ],
    tickets: [1, 2, 3, 4, 5, 7, 8, 9].map(n => ({
      tenant_id: n === 5 ? 'org-b' : 'org-a', id: 'ticket-' + n, version: 1,
      owner_id: n === 1 ? 'other' : 'staff', assignee_id: n === 2 ? 'other' : n === 7 ? null : 'staff',
      restricted: Number(n === 3), status: 'open', priority: 2,
      title: n === 8 ? 'example@example.com' : n === 9 ? 'Contact Alice Johnson' : 'Repair ticket ' + n,
      internal_note: 'Not in the response',
    })),
  });
}

export async function fixture(provider, identity = testIdentity()) {
  const dir = mkdtempSync(join(tmpdir(), 'ticket-detail-'));
  const path = join(dir, 'detail.sqlite');
  let db, host;
  async function stop() {
    await host?.close();
    host = undefined;
  }
  async function close() {
    await stop();
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    seed(path);
    db = openReadWrite(path);
    host = createTicketDetailHost({ path, identity, provider, corpusLanguage: 'en' });
    const base = await host.listen();
    const token = await tokenFor(host.directory, 'staff');
    const get = (n, bearer = token) => fetch(base + '/v1/tickets/ticket-' + n, {
      headers: { authorization: 'Bearer ' + bearer },
    });
    return { db, base, token, get, stop, close, revoke: host.revoke, directory: host.directory };
  } catch (e) { await close(); throw e; }
}
