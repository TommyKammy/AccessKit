// Build-time bridge only. Use v2's public API and write data, never executable source.
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

export function build({ Type, akField, defineResourceContract, stripAkMeta }) {
  const channel = { maxItemsPerCall: 50, forceStripRestricted: true, forceDlpOnFreeText: true };
  const schema = Type.Object({
    id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    title: akField(Type.String({ minLength: 1, maxLength: 200 }), {
      sensitivity: 'INTERNAL', writable: true, freeText: true,
    }),
    status: akField(Type.Union(['open', 'resolved', 'closed'].map(value => Type.Literal(value))), {
      sensitivity: 'INTERNAL', writable: true,
    }),
  }, { additionalProperties: false });
  const resource = defineResourceContract({
    name: 'Ticket', version: 'detail/1', tenantColumn: 'tenant_id', versionColumn: 'version',
    readSchema: schema, channelDefaults: { http: channel, mcp: channel, batch: channel, export: channel },
  });
  const columns = [...resource.index.fields].map(([name, { meta }]) => ({
    name, column: meta.dbColumn ?? name, sensitivity: meta.sensitivity, freeText: meta.freeText,
  }));
  const catalog = JSON.parse(readFileSync(new URL('../../docs/plan/v2-05/catalog.example.json', import.meta.url)));
  const ticket = catalog.resourceTypes[0];
  const fields = columns.map(c => c.name);
  const generated = {
    ...ticket,
    fields: fields.map(name => ({ name, type: 'string' })),
    actions: [
      { id: 'read', direction: 'read', fields },
      { id: 'update', direction: 'write', fields: [...resource.index.writableFields] },
    ],
  };
  if (!isDeepStrictEqual(ticket, generated)) throw new Error('ADR-063 catalog drift');
  const artifact = { version: resource.version, columns, schema: stripAkMeta(schema),
    catalog: { ...catalog, resourceTypes: [generated] } };
  const path = new URL('../../examples/reference-host/config/ticket-detail.generated.json', import.meta.url);
  const bytes = JSON.stringify(artifact, null, 2) + '\n';
  if (process.argv[2] === '--write') writeFileSync(path, bytes);
  else if (readFileSync(path, 'utf8') !== bytes) throw new Error('Regenerate the Ticket detail contract');
}
