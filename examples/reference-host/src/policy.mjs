// Policy activation for the I0 host: read the stored catalog and policy, compute their digests,
// and compile once per tenant (ADR-015). The digest is over the stored bytes; compilePolicy gets
// the parsed objects, so the host must make sure both describe the same document.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { parseStrictJson } from '@accesskit-js/gateway/json';

const DOCUMENT_LIMITS = Object.freeze({ maxDepth: 64, maxNodes: 1000000 });

export const sha256 = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/**
 * A stored JSON document's bytes (ADR-024): strict UTF-8 without BOM, no duplicate keys (JSON.parse
 * would keep the last one). The digest is over these exact bytes. Throws otherwise. I1-06: the same
 * check when a policy is published and when a stored revision is loaded.
 */
export function documentOf(bytes) {
  // ADR-024: the digest covers these exact bytes, so nothing may be dropped or replaced in decoding.
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new Error('BOM in a stored policy document');
  // G1-02d (DOC-10 (c)): the Gateway's strict JSON (fatal UTF-8, no duplicate key, JSON.parse), with its
  // widest limits: a stored document is bounded by its own checks (ADR-024), not by a request's.
  const parsed = parseStrictJson(bytes, DOCUMENT_LIMITS);
  if (parsed.status !== 'ok') throw new Error('a stored policy document that is not strict JSON');
  return { value: parsed.value, digest: sha256(bytes) };
}

/** Reads a stored JSON document from a file (documentOf). */
export const readDocument = (path) => documentOf(readFileSync(path));

/**
 * Compiles the stored policy for its tenant. Returns { tenantId, compiled } or throws: a host
 * never serves with a policy that did not compile (no partial activation).
 */
export function activatePolicy(policyPath, catalogPath) {
  const policy = readDocument(policyPath);
  const catalog = readDocument(catalogPath);
  const policyRef = { id: policy.value.id, revision: policy.value.revision, digest: policy.digest, semanticsVersion: 'strict/1' };
  const catalogRef = { id: catalog.value.id, revision: catalog.value.revision, digest: catalog.digest };
  const r = compilePolicy(policy.value, policyRef, catalog.value, catalogRef, createCaslProvider());
  if (r.status !== 'ok') throw new Error(`policy did not compile: ${r.reasonCode}/${r.stage}`);
  return { tenantId: r.compiled.tenantId, compiled: r.compiled, catalog: catalog.value };
}

/**
 * Compiles the stored protection profile (D1-02) against the tenant's compiled policy. Read with
 * the same rules as policies (ADR-024). Throws if it does not compile: no response is served
 * without a protection profile.
 */
export function activateProtection(compiled, profilePath, options) {
  const profile = readDocument(profilePath);
  const r = compileProtectionProfile(compiled, profile.value, options);
  if (r.status !== 'ok') throw new Error(`protection profile did not compile: ${r.detail}`);
  return r.protection;
}
