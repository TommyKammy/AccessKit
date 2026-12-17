// CI-02: every property test runs with AK_SEED and AK_RUNS (test/support/runs.mjs). A file that calls
// fc.assert must read them, pass parameters to every call, and fix neither the seed nor the runs as a
// number. Checked on the source text; each kind of violation is shown on a synthetic source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

/** The arguments of a call whose `(` is at `open`, as source slices (strings, templates, comments and regexes skipped). */
function argumentsAt(src, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  let prev = '(';
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 1; continue; }
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
      prev = c;
      continue;
    }
    if (c === '/' && '(,=:[!&|?{};>'.includes(prev)) {
      let inClass = false;
      for (i++; i < src.length && (src[i] !== '/' || inClass); i++) {
        if (src[i] === '\\') i++;
        else if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
      }
      prev = 'x';
      continue;
    }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) {
      depth--;
      if (depth === 0) {
        const last = src.slice(start, i).trim();
        if (last !== '') args.push(last);
        return args;
      }
    } else if (c === ',' && depth === 1) {
      args.push(src.slice(start, i).trim());
      start = i + 1;
    }
    if (!/\s/.test(c)) prev = c;
  }
  return null;
}

/** What is wrong with a source that calls fc.assert; [] if nothing. */
function problemsOf(src) {
  const problems = [];
  const calls = [...src.matchAll(/\bfc\.assert\(/g)];
  if (calls.length === 0) return problems;
  if (!/from '[./]*test\/support\/(runs|fixtures)\.mjs'|from '\.\.\/support\/(runs|fixtures)\.mjs'/.test(src)) problems.push('does not import AK_SEED / AK_RUNS from test/support');
  for (const m of calls) {
    const args = argumentsAt(src, m.index + m[0].length - 1);
    const line = src.slice(0, m.index).split('\n').length;
    if (args === null) problems.push(`line ${line}: unbalanced fc.assert call`);
    else if (args.length < 2) problems.push(`line ${line}: fc.assert without parameters`);
  }
  for (const m of src.matchAll(/\b(numRuns|seed)\s*:\s*-?[0-9]/g)) problems.push(`line ${src.slice(0, m.index).split('\n').length}: ${m[1]} fixed as a number`);
  return problems;
}

function filesUnder(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else if (name.endsWith('.mjs')) out.push(p);
  }
  return out;
}

const testDirs = () => [
  join(root, 'test'),
  ...['packages', 'examples'].flatMap((top) => readdirSync(join(root, top)).map((n) => join(root, top, n, 'test'))),
].filter((d) => { try { return statSync(d).isDirectory(); } catch { return false; } });

test('every fc.assert in the workspace runs with AK_SEED and AK_RUNS', () => {
  const found = {};
  let calls = 0;
  const self = fileURLToPath(import.meta.url);
  for (const f of testDirs().flatMap(filesUnder).filter((f) => f !== self)) {
    const src = readFileSync(f, 'utf8');
    calls += [...src.matchAll(/\bfc\.assert\(/g)].length;
    const p = problemsOf(src);
    if (p.length > 0) found[relative(root, f)] = p;
  }
  assert.deepEqual(found, {});
  assert.ok(calls >= 40, `only ${calls} fc.assert calls found: the scan missed files`);
});

test('the check finds each kind of violation', () => {
  const imp = "import { params } from '../../../test/support/runs.mjs';\n";
  assert.deepEqual(problemsOf(`${imp}fc.assert(fc.property(fc.nat(), (n) => n >= 0), params(100));`), []);
  assert.deepEqual(problemsOf("fc.assert(fc.property(fc.nat(), (n) => n >= 0), params(100));"), ['does not import AK_SEED / AK_RUNS from test/support']);
  assert.deepEqual(problemsOf(`${imp}fc.assert(fc.property(fc.nat(), (n) => n >= 0));`), ['line 2: fc.assert without parameters']);
  assert.deepEqual(problemsOf(`${imp}fc.assert(fc.property(fc.nat(), (n) => n >= 0), { numRuns: 300 });`), ['line 2: numRuns fixed as a number']);
  assert.deepEqual(problemsOf(`${imp}fc.assert(fc.property(fc.nat(), (n) => n >= 0), { seed: 1, numRuns: RUNS });`), ['line 2: seed fixed as a number']);
  // Parentheses and commas inside strings, templates, regexes and comments do not end the call.
  assert.deepEqual(problemsOf(`${imp}fc.assert(fc.property(fc.string(), (s) => /^[(,]*$/.test(s) || s !== ')' || \`\${s},(\` !== '' /* ), */), params(10));`), []);
  assert.deepEqual(problemsOf(`${imp}fc.assert(fc.property(fc.string(), (s) => /[)]/.test(s) || ',' !== s));`), ['line 2: fc.assert without parameters']);
});
