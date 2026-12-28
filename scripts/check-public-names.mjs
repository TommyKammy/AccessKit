// REL-06. Run only with approval for anonymous public npm lookups.
// Never use npm credentials or equate a missing public record with permission to publish.
import { fileURLToPath } from 'node:url';
import { PACKAGES, PRODUCT_VERSION } from './product-packages.mjs';

export function publicNames() {
  const names = Object.values(PACKAGES).map(p => p.name).sort();
  const seen = new Set();
  for (const name of names) {
    const normalized = name.replace(/[._-]/g, '');
    if (!/^@accesskit-js\/[a-z0-9][a-z0-9-]*$/.test(name) || seen.has(normalized)) {
      throw new Error('Review package name: ' + name);
    }
    seen.add(normalized);
  }
  return names;
}

export async function lookup(name, request) {
  try {
    const response = await request('https://registry.npmjs.org/' + name.replace('/', '%2f'), {
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (response.status === 200 || response.status === 404) {
      const data = await response.json();
      if (response.status === 404 && data?.error === 'Not found') return 'no-public-record';
      if (response.status === 200 && data?.name === name && data.versions) {
        return Object.hasOwn(data.versions, PRODUCT_VERSION) ? 'version-exists' : 'name-exists';
      }
    }
  } catch {
    // Transport failures do not establish registry state.
  }
  return 'unknown';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const names = publicNames();
  const args = process.argv.slice(2);
  if (!args.length) console.log(names.join('\n'));
  else if (args.length === 1 && args[0] === '--registry') {
    for (const name of names) {
      const status = await lookup(name, fetch);
      console.log(JSON.stringify({ at: new Date().toISOString(), name, version: PRODUCT_VERSION, status }));
      if (status !== 'no-public-record') process.exitCode = 1;
    }
  } else throw new Error('Usage: node scripts/check-public-names.mjs [--registry]');
}
