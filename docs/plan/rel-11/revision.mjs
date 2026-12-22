// Both the measurement and saved-package consumer use the same external pin.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const verifiers = new Map([
  [undefined, '../rel-09/verify.sh'],
  ['--rel-13', '../rel-13/verify.sh'],
  ['--rel-14', '../rel-14/verify.sh'],
  ['--rel-14-f315bf9', '../rel-14-f315bf9/verify.sh'],
  ['--adr-072', '../rel-14-adr-072/verify.sh'],
]);

export function revision(args) {
  const [flag] = args;
  const path = verifiers.get(flag);
  assert.ok(path && args.length <= 1, 'unknown verification revision');
  const preview = flag === '--adr-072';
  return {
    verifier: fileURLToPath(new URL(path, import.meta.url)),
    protocol: preview ? 'ADR-072-HTTP-1' : 'ADR-064-HTTP-1',
    mode: preview ? '--workflow' : '--inputs',
  };
}
