/**
 * Product packages, the runtime dependencies each tarball may declare, and its peers.
 * `runtimePeers`: peers the runtime code imports. @accesskit-js/core must be one instance per
 * application (its CompiledPolicy registry is module state), so packages that call into it take it
 * as a peer, never as a dependency of their own. `entries`: the intended JS and declaration entries (default: index).
 */
export const PRODUCT_VERSION = '0.1.1';
export const NODE_RANGE = '>=26.13.0 <27';

// Do not treat this inventory as authorization to publish.
export const PACKAGES = Object.freeze({
  contract: { name: '@accesskit-js/contract', dependencies: { '@sinclair/typebox': '0.34.52' }, peerDependencies: {} },
  core: { name: '@accesskit-js/core', dependencies: {}, peerDependencies: {} },
  'provider-casl': { name: '@accesskit-js/provider-casl', dependencies: { '@casl/ability': '7.1.3' }, peerDependencies: { '@accesskit-js/core': PRODUCT_VERSION } },
  'protector-json': { name: '@accesskit-js/protector-json', dependencies: {}, peerDependencies: { '@accesskit-js/core': PRODUCT_VERSION }, runtimePeers: ['@accesskit-js/core'] },
  enforcement: {
    name: '@accesskit-js/enforcement', dependencies: {},
    // D2-01b: @accesskit-js/dlp is a peer for its types only (the scanner is the host's object).
    peerDependencies: { '@accesskit-js/core': PRODUCT_VERSION, '@accesskit-js/dlp': PRODUCT_VERSION, '@accesskit-js/protector-json': PRODUCT_VERSION }, runtimePeers: ['@accesskit-js/core', '@accesskit-js/protector-json'],
  },
  // I1-07: the audit port only (ADR-071).
  audit: { name: '@accesskit-js/audit', dependencies: {}, peerDependencies: {} },
  // D2-01: the Detector port, the DLP profile and the scanner; no dependency on the core (ADR-008).
  dlp: { name: '@accesskit-js/dlp', dependencies: {}, peerDependencies: {} },
  // D2-02a: the fixed detectors, one entry each (no root entry: importing ./email must not load the
  // phone library); @accesskit-js/dlp for its types only (ADR-051).
  'dlp-detectors': {
    name: '@accesskit-js/dlp-detectors', dependencies: { 'libphonenumber-js': '1.13.17' }, peerDependencies: { '@accesskit-js/dlp': PRODUCT_VERSION }, runtimePeers: [],
    entries: ['email', 'phone'],
  },
  // D2-02b: the Secretlint adapter; @secretlint/core (Node only) and internal range validation (ADR-071).
  'dlp-secretlint': {
    name: '@accesskit-js/dlp-secretlint', dependencies: { '@secretlint/core': '14.1.0' }, peerDependencies: { '@accesskit-js/dlp': PRODUCT_VERSION }, runtimePeers: [],
  },
  // I3-01a: the Kysely plan adapter; Kysely is the host's instance (a runtime peer), the core is for types (ADR-037).
  'plan-kysely': {
    // I3-04b: ./list calls authorize and planAccess, so the core is a runtime peer (one instance, the host's).
    name: '@accesskit-js/plan-kysely', dependencies: {}, peerDependencies: { '@accesskit-js/core': PRODUCT_VERSION, kysely: '0.29.9' }, runtimePeers: ['kysely', '@accesskit-js/core'],
    // I3-04a: the shared cursor store (subpath ./cursor, ADR-055 P1). I3-04b: the list page (./list, P2).
    entries: ['index', 'cursor', 'list'],
  },
  // I3-04c: the audit outbox on PostgreSQL (ADR-057, ADR-055 P3). Kysely is the host's instance; the
  // audit package validates the events and names the sink port (one instance, the host's).
  'audit-kysely': {
    name: '@accesskit-js/audit-kysely', dependencies: {}, peerDependencies: { '@accesskit-js/audit': PRODUCT_VERSION, kysely: '0.29.9' }, runtimePeers: ['kysely', '@accesskit-js/audit'],
  },
  // G1-01b: the jose identity adapter (ADR-058); jose pinned, its own dependency.
  // G1-01c: ./jwks, the JWKS fetch and cache (the host's fetch).
  'identity-jose': { name: '@accesskit-js/identity-jose', dependencies: { jose: '6.2.19' }, peerDependencies: {}, runtimePeers: [], entries: ['index', 'jwks'] },
  // G1-02b: the limited-API gateway (ADR-059); hono pinned, its own dependency. The Node adapter is
  // the host's (a devDependency for the package's tests only, ADR-059 decision 2).
  // G1-02c: @accesskit-js/identity-jose is a peer for the verification result's type only (ADR-059 §1, §7).
  // G1-02e: ./json, the strict JSON check on its own (DOC-10 (c)).
  // G1-03b: ./upstream, the calls to registered upstream endpoints (the host's fetch, ADR-060 §4).
  // ADR-070: only ./facade imports authorization and enforcement.
  gateway: {
    name: '@accesskit-js/gateway', dependencies: { hono: '4.13.26' },
    peerDependencies: { '@accesskit-js/core': PRODUCT_VERSION, '@accesskit-js/enforcement': PRODUCT_VERSION, '@accesskit-js/identity-jose': PRODUCT_VERSION, '@accesskit-js/protector-json': PRODUCT_VERSION },
    optionalPeers: ['@accesskit-js/core', '@accesskit-js/enforcement', '@accesskit-js/protector-json'],
    runtimePeers: ['@accesskit-js/core', '@accesskit-js/enforcement'], entries: ['index', 'json', 'facade/index', 'upstream'],
  },
});
