// REL-08. Read-only inventory after an interrupted release. Never send, install or
// unpack observed artifacts. Only the operator's original REL-07 pair is trusted.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareDistribution } from './check-distribution.mjs';
import { archiveName, checkPreview } from './preview.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const plan = checkPreview();
const text = path => readFileSync(path, 'utf8');
const heading = (commit, summary) => [commit, digest(summary)].join('\t');

export function template(commit, summary) {
  return [heading(commit, summary), ...plan.packages.map(name => name + '\tunknown')].join('\n') + '\n';
}

export function reconcile(commit, summary, expected, observations, directory) {
  const [binding, ...lines] = observations.replace(/\r?\n$/, '').split(/\r?\n/);
  assert.equal(binding, heading(commit, summary));
  assert.equal(lines.length, plan.packages.length);
  assert.ok(lstatSync(directory).isDirectory());
  const files = new Set(readdirSync(directory));
  const matched = [], pending = [], unknown = [], mismatch = [];
  let gap = false;
  let outOfOrder = false;
  for (const [index, name] of plan.packages.entries()) {
    const [key, state, ...fields] = lines[index].split('\t');
    assert.equal(key, name);
    if (state === 'published') {
      if (gap) outOfOrder = true;
      const file = archiveName(name);
      const present = files.delete(file);
      const target = [plan.registry, plan.version, plan.access, plan.version];
      if (fields.length !== target.length || fields.some((v, i) => v !== target[i])) {
        mismatch.push(name);
      } else if (!present) {
        unknown.push(name);
      } else {
        const path = join(directory, file);
        const stat = lstatSync(path);
        assert.ok(stat.isFile());
        const item = expected[name];
        if (stat.size === item.bytes && digest(readFileSync(path)) === item.sha256) matched.push(name);
        else mismatch.push(name);
      }
    } else {
      assert.equal(fields.length, 0);
      gap = true;
      if (state === 'unknown') unknown.push(name);
      else if (state === 'unattempted' || state === 'confirmed-absent') pending.push(name);
      else if (state === 'mismatch') mismatch.push(name);
      else throw new Error('Invalid observation');
    }
  }
  assert.equal(files.size, 0);
  const result = mismatch.length || outOfOrder ? 'incident' : unknown.length ? 'unknown'
    : pending.length ? 'incomplete' : 'matched';
  return { result, outOfOrder, matched, pending, unknown, mismatch };
}

function main(args) {
  assert.equal(args.length, 2);
  const [out, input] = args;
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', cwd: new URL('../', import.meta.url) }).trim();
  const commit = text(join(out, 'commit')).trim();
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('status', '--porcelain'), '');
  const locks = new URL('../test/consumer/locks/', import.meta.url);
  const inputs = ['release/preview.json', 'pnpm-lock.yaml',
    ...readdirSync(locks).filter(name => /\.(json|yaml)$/.test(name)).map(name => 'test/consumer/locks/' + name)];
  const hashes = inputs.map(path => digest(readFileSync(new URL('../' + path, import.meta.url))) + '  ' + path);
  assert.deepEqual(text(join(out, 'inputs.sha256')).trimEnd().split('\n').sort(), hashes.sort());
  const read = name => JSON.parse(text(join(out, name + '.json')));
  const standard = read('standard');
  const summary = compareDistribution(standard, read('postgres'), {
    standard: join(out, 'standard'), postgres: join(out, 'postgres'),
  }) + '\n';
  assert.equal(text(join(out, 'checked.txt')), summary);
  if (input === '--template') {
    process.stdout.write(template(commit, summary));
    return;
  }
  const result = reconcile(commit, summary, standard.packages,
    text(join(input, 'observations.tsv')), join(input, 'tarballs'));
  console.log(JSON.stringify(result, null, 2));
  if (result.result !== 'matched') process.exitCode = 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch {
    console.error('STOP: check the clean checkout, REL-07 evidence and observation format. Do not retry publication.');
    process.exitCode = 1;
  }
}
