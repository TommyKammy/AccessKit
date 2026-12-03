// G0-04: build-time Ajv standalone validators for the trusted, fixed schemas.
// No dynamic compile at runtime: consumers import the generated module only.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import standaloneCode from 'ajv/dist/standalone/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const plan = join(here, '../../../docs/plan/v0.1/contracts');
const out = join(here, '../out');
const load = (f) => JSON.parse(readFileSync(join(plan, f), 'utf8'));

const ajv = new Ajv2020({
  strict: true,
  allErrors: false,
  code: { source: true, esm: true, optimize: true },
  // Do not allow $data or custom keywords from schemas.
  $data: false,
  validateFormats: false,
});
const policy = load('policy.schema.json');
const catalog = load('catalog.schema.json');
ajv.addSchema(policy);
ajv.addSchema(catalog);

const raw = standaloneCode(ajv, {
  validatePolicy: policy.$id,
  validateCatalog: catalog.$id,
});
// Finding (G0-04): Ajv 8.20.0 `code.esm: true` still emits `require()` for runtime helpers,
// which throws in a real ES module. Rewrite them into static imports (allow-listed helpers only).
const ALLOWED_HELPERS = new Set(['ajv/dist/runtime/equal', 'ajv/dist/runtime/ucs2length']);
const helperImports = [];
const code = raw.replace(/const (func\d+) = require\("([^"]+)"\)\.default;/g, (_, name, spec) => {
  if (!ALLOWED_HELPERS.has(spec)) throw new Error(`unexpected runtime helper: ${spec}`);
  helperImports.push(`import ${name}$mod from "${spec}.js";`);
  return `const ${name} = ${name}$mod.default;`;
});
if (/require\(/.test(code)) throw new Error('unrewritten require() remains in generated validators');
const finalCode = `${helperImports.join('\n')}\n${code.replace(/^"use strict";/, '')}`;
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'validators.mjs'), finalCode);

const requires = [...raw.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]);
console.log(JSON.stringify({ rawBytes: Buffer.byteLength(raw), bytes: Buffer.byteLength(finalCode), rewrittenRequires: [...new Set(requires)] }));
