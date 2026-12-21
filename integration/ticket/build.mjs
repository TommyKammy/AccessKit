// Build-time only. Host-owned roles and condition attributes stay outside the definition.
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { ticketContract as resource } from '../../examples/reference-host/config/ticket-contract.mjs';

const catalog = JSON.parse(readFileSync(new URL('../../docs/plan/v2-05/catalog.example.json', import.meta.url)));
const ticket = catalog.resourceTypes[0];
const generated = {
  ...ticket,
  type: resource.name,
  fields: resource.catalogFields,
  actions: [
    { id: 'read', direction: 'read', fields: resource.readFields },
    { id: 'update', direction: 'write', fields: resource.writeFields },
  ],
};
if (catalog.resourceTypes.length !== 1 || !isDeepStrictEqual(ticket, generated)) throw new Error('ADR-063 catalog drift');
const columns = resource.readFields.map(name => {
  const field = resource.index[name];
  if (field?.id !== name) throw new Error('Ticket requires a flat, one-to-one field mapping');
  return { name, column: field.column, sensitivity: field.meta.sensitivity, freeText: field.meta.freeText };
});
const artifact = { version: resource.version, columns, schema: resource.publicSchemas.read,
  catalog: { ...catalog, resourceTypes: [generated] } };
const path = new URL('../../examples/reference-host/config/ticket-detail.generated.json', import.meta.url);
const bytes = JSON.stringify(artifact, null, 2) + '\n';
if (process.argv[2] === '--write') writeFileSync(path, bytes);
else if (readFileSync(path, 'utf8') !== bytes) throw new Error('Regenerate with pnpm run build:ticket');
