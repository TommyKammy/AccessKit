/**
 * Product packages, the runtime dependencies each tarball may declare, and its peers.
 * `runtimePeers`: peers the runtime code imports. @accesskit/core must be one instance per
 * application (its CompiledPolicy registry is module state), so packages that call into it take it
 * as a peer, never as a dependency of their own. `entries`: the intended JS and declaration entries (default: index).
 * `pendingEntries`: extra subpaths in the current private archives, outside the release list.
 */
export const PRODUCT_VERSION = '0.1.0';
export const NODE_RANGE = '>=26.13.0 <27';

// REL-01: development archives still include two entries under review for REL-02.
// Do not treat this inventory as authorization to publish.
export const PACKAGES = Object.freeze({
  contract: { name: '@accesskit/contract', dependencies: { '@sinclair/typebox': '0.34.52' }, peerDependencies: {} },
  core: { name: '@accesskit/core', dependencies: {}, peerDependencies: {} },
  'provider-casl': { name: '@accesskit/provider-casl', dependencies: { '@casl/ability': '7.1.3' }, peerDependencies: { '@accesskit/core': PRODUCT_VERSION } },
  'protector-json': { name: '@accesskit/protector-json', dependencies: {}, peerDependencies: { '@accesskit/core': PRODUCT_VERSION }, runtimePeers: ['@accesskit/core'] },
  enforcement: {
    name: '@accesskit/enforcement', dependencies: {},
    // D2-01b: @accesskit/dlp is a peer for its types only (the scanner is the host's object).
    peerDependencies: { '@accesskit/core': PRODUCT_VERSION, '@accesskit/dlp': PRODUCT_VERSION, '@accesskit/protector-json': PRODUCT_VERSION }, runtimePeers: ['@accesskit/core', '@accesskit/protector-json'],
  },
  // I1-07: the audit port (root) and the Retraced adapter (subpath ./retraced); fetch is injected.
  audit: { name: '@accesskit/audit', dependencies: {}, peerDependencies: {}, pendingEntries: ['retraced'] },
  // D2-01: the Detector port, the DLP profile and the scanner; no dependency on the core (ADR-008).
  dlp: { name: '@accesskit/dlp', dependencies: {}, peerDependencies: {} },
  // D2-02a: the fixed detectors, one entry each (no root entry: importing ./email must not load the
  // phone library); @accesskit/dlp for its types only (ADR-051).
  'dlp-detectors': {
    name: '@accesskit/dlp-detectors', dependencies: { 'libphonenumber-js': '1.13.17' }, peerDependencies: { '@accesskit/dlp': PRODUCT_VERSION }, runtimePeers: [],
    entries: ['email', 'phone'], pendingEntries: ['offsets'],
  },
  // D2-02b: the Secretlint adapter; @secretlint/core (Node only) and the offsets of dlp-detectors.
  'dlp-secretlint': {
    name: '@accesskit/dlp-secretlint', dependencies: { '@accesskit/dlp-detectors': PRODUCT_VERSION, '@secretlint/core': '14.1.0' }, peerDependencies: { '@accesskit/dlp': PRODUCT_VERSION }, runtimePeers: [],
  },
  // I3-01a: the Kysely plan adapter; Kysely is the host's instance (a runtime peer), the core is for types (ADR-037).
  'plan-kysely': {
    // I3-04b: ./list calls authorize and planAccess, so the core is a runtime peer (one instance, the host's).
    name: '@accesskit/plan-kysely', dependencies: {}, peerDependencies: { '@accesskit/core': PRODUCT_VERSION, kysely: '0.29.9' }, runtimePeers: ['kysely', '@accesskit/core'],
    // I3-04a: the shared cursor store (subpath ./cursor, ADR-055 P1). I3-04b: the list page (./list, P2).
    entries: ['index', 'cursor', 'list'],
  },
  // I3-04c: the audit outbox on PostgreSQL (ADR-057, ADR-055 P3). Kysely is the host's instance; the
  // audit package validates the events and names the sink port (one instance, the host's).
  'audit-kysely': {
    name: '@accesskit/audit-kysely', dependencies: {}, peerDependencies: { '@accesskit/audit': PRODUCT_VERSION, kysely: '0.29.9' }, runtimePeers: ['kysely', '@accesskit/audit'],
  },
  // G1-01b: the jose identity adapter (ADR-058); jose pinned, its own dependency.
  // G1-01c: ./jwks, the JWKS fetch and cache (the host's fetch).
  'identity-jose': { name: '@accesskit/identity-jose', dependencies: { jose: '6.2.19' }, peerDependencies: {}, runtimePeers: [], entries: ['index', 'jwks'] },
  // G1-02b: the limited-API gateway (ADR-059); hono pinned, its own dependency. The Node adapter is
  // the host's (a devDependency for the package's tests only, ADR-059 decision 2).
  // G1-02c: @accesskit/identity-jose is a peer for the verification result's type only (ADR-059 §1, §7).
  // G1-02e: ./json, the strict JSON check on its own (DOC-10 (c)).
  // G1-03b: ./upstream, the calls to registered upstream endpoints (the host's fetch, ADR-060 §4).
  // ADR-070: only ./facade imports authorization and enforcement.
  gateway: {
    name: '@accesskit/gateway', dependencies: { hono: '4.13.23' },
    peerDependencies: { '@accesskit/core': PRODUCT_VERSION, '@accesskit/enforcement': PRODUCT_VERSION, '@accesskit/identity-jose': PRODUCT_VERSION, '@accesskit/protector-json': PRODUCT_VERSION },
    optionalPeers: ['@accesskit/core', '@accesskit/enforcement', '@accesskit/protector-json'],
    runtimePeers: ['@accesskit/core', '@accesskit/enforcement'], entries: ['index', 'json', 'facade/index', 'upstream'],
  },
});
