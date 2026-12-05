// Policy activation for the I0 host: read the stored catalog and policy, compute their digests,
// and compile once per tenant (ADR-015). The digest is over the stored bytes; compilePolicy gets
// the parsed objects, so the host must make sure both describe the same document.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { compilePolicy } from '@accesskit/core';
import { createCaslProvider } from '@accesskit/provider-casl';
import { compileProtectionProfile } from '@accesskit/protector-json';

export const sha256 = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/**
 * A stored JSON document's bytes (ADR-024): strict UTF-8 without BOM, no duplicate keys (JSON.parse
 * would keep the last one). The digest is over these exact bytes. Throws otherwise. I1-06: the same
 * check when a policy is published and when a stored revision is loaded.
 */
export function documentOf(bytes) {
  // ADR-024: the digest covers these exact bytes, so nothing may be dropped or replaced in decoding.
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new Error('BOM in a stored policy document');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const value = JSON.parse(text);
  if (hasDuplicateKeys(text)) throw new Error('duplicate keys in a stored policy document');
  return { value, digest: sha256(bytes) };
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

/** True if any JSON object in the text repeats a key. A small scanner over valid JSON text. */
export function hasDuplicateKeys(text) {
  const stack = [];
  let i = 0;
  let expectKey = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const top = stack[stack.length - 1];
      if (expectKey && top instanceof Set) {
        const key = JSON.parse(text.slice(i, j + 1));
        if (top.has(key)) return true;
        top.add(key);
        expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (ch === '{') { stack.push(new Set()); expectKey = true; }
    else if (ch === '[') stack.push([]);
    else if (ch === '}' || ch === ']') stack.pop();
    else if (ch === ',') expectKey = stack[stack.length - 1] instanceof Set;
    i++;
  }
  return false;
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
