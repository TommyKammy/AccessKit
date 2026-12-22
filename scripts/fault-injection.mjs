// I3-03b: the fault-injection runner. The records under docs/measurements report how many injected
// faults the tests detect; until now the faults lived in throwaway scripts that no one else could run.
// The lists are scripts/faults/<id>.mjs, one per delta: each fault is a set of exact text replacements
// in the files under test, and each list names the test commands that must detect it.
//
// For each list:
//   1. The files a list touches must have no uncommitted changes (else refused; --allow-dirty to run
//      anyway: the files are restored to what they were, uncommitted changes included).
//   2. The baseline: the list's stages run once on the unchanged files and must pass (otherwise every
//      fault would look detected).
//   3. Each fault: its replacements are applied (each `find` must occur exactly once in its file), the
//      stages run in order until one fails (that stage detected it), and the files are restored and
//      compared with the originals, whatever happened.
// A stage detects a fault only when its tests ran and some failed: it exits non-zero and node:test
// reports `ℹ fail N` with N > 0. A stage that could not run its tests (Docker not starting, a command
// not found, a signal, the time limit) stops the whole run (exit 2) instead of counting as detected.
// The stages run as child processes without blocking, each in a process group of its own, so an
// interrupt (SIGINT, SIGTERM) stops the running stage and everything it started, waits for it to exit,
// restores the files, and exits 130 or 143; the time limit stops the whole group too.
// A list may name `after` stages (same shape): they run once the files are restored at the end of the
// run, for example to rebuild what the stages built from the faulty sources (a list over TypeScript
// sources builds in its first stage). An interrupt skips them: run the build (pnpm exec tsc -b) again.
// A fault may be marked `equivalent` with the reason no answer changes; a missed equivalent fault is
// not a failure. The exit code is 0 only if the baseline passed, every other fault was detected, and
// every file is as it was.
//
// Usage: node scripts/fault-injection.mjs <list id>... [--only <text in a fault's name>] [--allow-dirty] [--json <file>]
//        pnpm run faults -- I3-03a
// The PostgreSQL stages need Docker (run-postgres.mjs) and the build (pnpm exec tsc -b; `pnpm run faults` builds first).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(here, '..');
export const LISTS = join(here, 'faults');
const ID = /^[A-Z][0-9A-Z]*-[0-9A-Za-z-]+$/;

/** Checks a list's shape; throws a TypeError naming what is wrong. Returns the list. */
export function validateList(list, id) {
  const fail = (m) => { throw new TypeError(`fault list ${id}: ${m}`); };
  if (list === null || typeof list !== 'object') fail('not an object');
  if (list.id !== id) fail(`id is ${JSON.stringify(list.id)}`);
  if (typeof list.record !== 'string' || !list.record.startsWith('docs/measurements/')) fail('record: the measurement record it reproduces');
  if (!Array.isArray(list.stages) || list.stages.length === 0) fail('stages');
  const stageShape = (s) => typeof s?.name === 'string' && Array.isArray(s.argv) && s.argv.length > 0 && s.argv.every((a) => typeof a === 'string');
  if (!list.stages.every(stageShape)) fail('a stage: { name, argv }');
  if (list.after !== undefined && (!Array.isArray(list.after) || list.after.length === 0 || !list.after.every(stageShape))) fail('after: [{ name, argv }]');
  if (!Array.isArray(list.faults) || list.faults.length === 0) fail('faults');
  const names = new Set();
  for (const f of list.faults) {
    if (typeof f?.name !== 'string' || f.name.length === 0) fail('a fault without a name');
    if (names.has(f.name)) fail(`two faults named ${f.name}`);
    names.add(f.name);
    if (!Array.isArray(f.edits) || f.edits.length === 0) fail(`${f.name}: edits`);
    for (const e of f.edits) {
      if (typeof e?.file !== 'string' || typeof e.find !== 'string' || typeof e.replace !== 'string' || e.find.length === 0 || e.find === e.replace) fail(`${f.name}: an edit { file, find, replace }`);
      const abs = resolve(ROOT, e.file);
      if (relative(ROOT, abs).startsWith('..') || abs.split(sep).includes('node_modules') || e.file.startsWith('docs/')) fail(`${f.name}: ${e.file} is outside the code under test`);
    }
    if (f.equivalent !== undefined && (typeof f.equivalent !== 'string' || f.equivalent.length === 0)) fail(`${f.name}: equivalent is the reason`);
  }
  return list;
}

/** The list `id` (scripts/faults/<id>.mjs), checked. */
export async function loadList(id) {
  if (!ID.test(id)) throw new TypeError(`a list id such as I3-03a: ${JSON.stringify(id)}`);
  const file = join(LISTS, `${id}.mjs`);
  if (!existsSync(file)) throw new TypeError(`no fault list ${id} (${relative(ROOT, file)})`);
  return validateList((await import(pathToFileURL(file).href)).default, id);
}

/** Every list id in scripts/faults. */
export function listIds() {
  return readdirSync(LISTS).filter((f) => f.endsWith('.mjs')).map((f) => f.slice(0, -4)).sort();
}

/**
 * The files a fault leaves: `sources` (file -> text) with each edit applied in order. Throws when a
 * `find` does not occur exactly once in the text it is applied to.
 */
export function applyFault(sources, fault) {
  const out = new Map(sources);
  for (const e of fault.edits) {
    const text = out.get(e.file);
    if (text === undefined) throw new Error(`${fault.name}: ${e.file} not read`);
    const n = text.split(e.find).length - 1;
    if (n !== 1) throw new Error(`${fault.name}: the text to replace occurs ${n} times in ${e.file}: ${JSON.stringify(e.find.slice(0, 80))}`);
    out.set(e.file, text.replace(e.find, () => e.replace));
  }
  return out;
}

/** The files a list touches. */
export const filesOf = (list) => [...new Set(list.faults.flatMap((f) => f.edits.map((e) => e.file)))].sort();

/** The child process of the stage that is running, if any (an interrupt stops it). */
let active;

/**
 * Signals a stage's whole process group. A stage may be a wrapper that runs the tests in a process of
 * its own (run-postgres.mjs does, with spawnSync and inherited output); signalling the wrapper alone
 * would leave the tests running the faulty code, holding the output open.
 */
function signalStage(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

/**
 * Runs one stage. `outcome` is pass (exit 0), fail (its tests ran and some failed), or broken (it
 * could not run its tests: not started, a signal, the time limit, or a non-zero exit with no failed test).
 */
function runStage(stage, root, timeoutMs) {
  const argv = stage.argv.map((a, i) => (i === 0 && a === 'node' ? process.execPath : a));
  return new Promise((done) => {
    let out = '';
    let settled = false;
    let timedOut = false;
    // A stage run from inside node:test (this script's own test) must not report to that test runner;
    // and its output is read for `ℹ fail N`, so no colours (FORCE_COLOR would wrap the line in escapes).
    const env = { ...process.env, NO_COLOR: '1' };
    delete env.NODE_TEST_CONTEXT;
    delete env.FORCE_COLOR;
    // detached: the stage leads a process group of its own, so the group can be signalled as one.
    const child = spawn(argv[0], argv.slice(1), { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    active = child;
    const timer = setTimeout(() => { timedOut = true; signalStage(child, 'SIGKILL'); }, timeoutMs);
    const finish = (status, signal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (active === child) active = undefined;
      // Escapes are removed as well, in case a stage colours its output anyway.
      const summaries = out.replace(/\x1b\[[0-9;]*m/g, '').matchAll(/^ℹ fail (\d+)$/gm);
      const counts = Array.from(summaries, match => Number(match[1]));
      const failed = counts.length === 0 ? undefined : counts.reduce((sum, n) => sum + n, 0);
      const outcome = error === undefined && !timedOut && signal === null && status === 0 ? 'pass'
        : error === undefined && !timedOut && signal === null && failed !== undefined && failed > 0 ? 'fail' : 'broken';
      const why = error !== undefined ? error.message : timedOut ? `no result in ${timeoutMs} ms` : signal !== null ? `ended by ${signal}` : `exit ${status}`;
      done({ outcome, status, signal, failed, why, tail: out.trim().split('\n').slice(-12).join('\n') });
    };
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { out += d; });
    child.on('error', (e) => finish(null, null, e));
    // When the stage's own process has exited, whatever it left behind in its group is stopped too (else
    // the output stays open and 'close' never comes).
    child.on('exit', () => signalStage(child, 'SIGKILL'));
    child.on('close', (status, signal) => finish(status, signal, undefined));
  });
}

/** Runs the stages in order until one does not pass: that stage's result, or undefined when all pass. */
async function runStages(list, root, timeoutMs) {
  for (const stage of list.stages) {
    const r = await runStage(stage, root, timeoutMs);
    if (r.outcome !== 'pass') return { stage: stage.name, ...r };
  }
  return undefined;
}

/**
 * Runs one list (`root`: the directory its files and stages are relative to, the repository by default;
 * `timeoutMs`: the limit for one stage). Throws when the baseline does not pass or a stage could not run
 * its tests. Returns { id, baseline, results: [{ name, verdict, stage?, failed? }] }, verdict one of
 * detected, missed, equivalent (missed, as expected), equivalent_detected.
 */
export async function runList(list, { only, allowDirty = false, log = () => {}, root = ROOT, timeoutMs = 15 * 60 * 1000 } = {}) {
  const files = filesOf(list);
  if (!allowDirty) {
    const dirty = spawnSync('git', ['status', '--porcelain', '--', ...files], { cwd: root, encoding: 'utf8' }).stdout.trim();
    if (dirty !== '') throw new Error(`${list.id}: uncommitted changes in the files under test (--allow-dirty to run anyway):\n${dirty}`);
  }
  const originals = new Map(files.map((f) => [f, readFileSync(join(root, f), 'utf8')]));
  const faults = list.faults.filter((f) => only === undefined || f.name.includes(only));
  // Every fault applies to the unchanged files before any test runs (a list out of step with the code fails here).
  for (const f of faults) applyFault(originals, f);
  const restore = () => { for (const [f, text] of originals) writeFileSync(join(root, f), text); };
  // An interrupt stops the running stage and waits for it to exit (so nothing still runs the faulty code),
  // then restores the files. A second signal while it waits is ignored.
  let interrupted = false;
  const onSignal = (s) => {
    if (interrupted) return;
    interrupted = true;
    const leave = () => { restore(); process.exit(s === 'SIGINT' ? 130 : 143); };
    const child = active;
    if (child === undefined) leave();
    else { child.once('close', leave); child.once('error', leave); signalStage(child, s); }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  let completed = false;
  try {
    const base = await runStages(list, root, timeoutMs);
    if (base !== undefined) throw new Error(`${list.id}: the baseline ${base.outcome === 'fail' ? 'fails' : 'could not run'} at ${base.stage} (${base.why}):\n${base.tail}`);
    log(`${list.id}: baseline passes (${list.stages.map((s) => s.name).join(', ')})`);
    const results = [];
    for (const f of faults) {
      let caught;
      try {
        for (const [file, text] of applyFault(originals, f)) if (text !== originals.get(file)) writeFileSync(join(root, file), text);
        caught = await runStages(list, root, timeoutMs);
      } finally {
        restore();
      }
      if (caught?.outcome === 'broken') throw new Error(`${list.id}: ${caught.stage} could not run its tests with ${f.name} (${caught.why}); the run stops here:\n${caught.tail}`);
      for (const [file, text] of originals) {
        if (readFileSync(join(root, file), 'utf8') !== text) throw new Error(`${list.id}: ${file} was not restored after ${f.name}`);
      }
      const verdict = f.equivalent === undefined ? (caught ? 'detected' : 'missed') : (caught ? 'equivalent_detected' : 'equivalent');
      const r = { name: f.name, verdict, ...(caught ? { stage: caught.stage, failed: caught.failed } : {}) };
      results.push(r);
      log(`${list.id}\t${verdict}\t${caught ? `${caught.stage}: ${caught.failed ?? '?'} failed` : '-'}\t${f.name}`);
    }
    completed = true;
    return { id: list.id, record: list.record, baseline: 'pass', results };
  } finally {
    restore();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    // On the restored files (whether or not the run completed); a failure is reported only when nothing else was.
    for (const stage of list.after ?? []) {
      const r = await runStage(stage, root, timeoutMs);
      if (r.outcome !== 'pass' && completed) throw new Error(`${list.id}: ${stage.name} after the run did not pass (${r.why}):\n${r.tail}`);
    }
  }
}

/** The counts of a list's results. */
export function summary({ results }) {
  const n = (v) => results.filter((r) => r.verdict === v).length;
  return { total: results.length, detected: n('detected'), missed: n('missed'), equivalent: n('equivalent'), equivalentDetected: n('equivalent_detected') };
}

async function main(argv) {
  const ids = [];
  let only;
  let json;
  let allowDirty = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') continue; // pnpm run faults -- <args> passes the separator through
    else if (argv[i] === '--only') only = argv[++i];
    else if (argv[i] === '--json') json = argv[++i];
    else if (argv[i] === '--allow-dirty') allowDirty = true;
    else if (argv[i] === '--all') ids.push(...listIds());
    else ids.push(argv[i]);
  }
  if (ids.length === 0) throw new TypeError(`usage: fault-injection.mjs <list id>... | --all (lists: ${listIds().join(', ')})`);
  const lists = [];
  for (const id of ids) lists.push(await loadList(id));
  const out = [];
  let ok = true;
  for (const list of lists) {
    const r = await runList(list, { only, allowDirty, log: (l) => console.log(l) });
    const s = summary(r);
    console.log(`${list.id}: ${s.detected} of ${s.total - s.equivalent - s.equivalentDetected} detected; equivalent ${s.equivalent + s.equivalentDetected} (${s.equivalentDetected} of them detected); missed ${s.missed}`);
    if (s.missed > 0) ok = false;
    out.push({ ...r, summary: s });
  }
  if (json !== undefined) writeFileSync(json, `${JSON.stringify(out, null, 2)}\n`);
  return ok ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(`fault-injection: ${e.message}`);
    process.exit(2);
  });
}
