// G1-03c (ADR-060 §5, §7; G04, G05): a resource type the reference host reads from an upstream endpoint
// instead of its own store, served by the Gateway at GET /v1/<path>/:id (host.mjs `upstreamResources`).
//
// A descriptor names:
//   - `path`: the route segment, as resources.mjs (lower case letters and '-'), not a served type's;
//   - `type`: the catalog resource type (its read profile's);
//   - `protections`: tenant ID -> the type's read profile, `get(tenantId)`;
//   - `load`: an upstreamLoad of @accesskit/facade (a registered endpoint of @accesskit/gateway/upstream,
//     and the mapping of its JSON to the snapshot and field values);
//   - optional `dlp`: `{ output }`, the type's output DLP scanner (as resources.mjs).
// The list, updates and host authorization are not offered for such a type in v0.1 (ADR-060 §4: reads
// only).
//
// upstreamTicketOf is the mapping of the mock upstream used by the tests: a ticket as JSON
// ({ id, tenantId, version, ownerId, restricted, status, priority, title, internalNote }), taken only if
// it is the requested ID in the principal's tenant (any other answer is "no such ticket": 404).

const PATH = /^[a-z][a-z-]{0,31}$/;
const plain = (v) => typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype;

/** Checks an upstream descriptor's shape (a host built from a bad one fails at creation). */
export function checkUpstreamResource(r) {
  if (!plain(r) || typeof r.path !== 'string' || !PATH.test(r.path) || typeof r.type !== 'string'
    || typeof r.protections?.get !== 'function' || r.load?.kind !== 'upstream'
    || (r.dlp !== undefined && (!plain(r.dlp) || (r.dlp.output !== undefined && typeof r.dlp.output?.scan !== 'function')))) {
    throw new TypeError('upstream resource: a descriptor (see upstream.mjs)');
  }
  return r;
}

const ATTRIBUTES = Object.freeze({ ownerId: 'string', restricted: 'boolean', status: 'string', priority: 'number' });
const FIELDS = Object.freeze(['id', 'title', 'status', 'internalNote']);

/**
 * The upstream ticket JSON as a LoadedResource (upstreamLoad's toLoaded), or undefined: not an object,
 * another ID or tenant, or no string version. Attributes and fields of the wrong JSON type are left out
 * (authorize and the projection then refuse what they need).
 */
export function upstreamTicketOf(value, { id, principal }) {
  if (!plain(value) || value.id !== id || value.tenantId !== principal.tenantId || typeof value.version !== 'string') return undefined;
  const attributes = {};
  for (const [name, type] of Object.entries(ATTRIBUTES)) if (typeof value[name] === type) attributes[name] = value[name];
  const values = {};
  for (const name of FIELDS) if (typeof value[name] === 'string') values[name] = value[name];
  return { resource: { type: 'Ticket', id, tenantId: value.tenantId, version: value.version, attributes }, values };
}
