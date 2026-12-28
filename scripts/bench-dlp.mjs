// DLP budget and deadline gate (D2-03b; L04; 08 §2 "DLP: 1/16/64 KiB日本語・英語text、Detector別
// p50/p95/p99・検出精度・timeout率。具体値はD2採用試験で固定"; 04 §5). Run through
// `pnpm run bench:dlp`, which first builds the packages (tsc -b).
//
// The parent starts three independent child processes (`node --expose-gc`), one after the other,
// and checks each one against the budgets below. A child measures, after a warm-up:
//
// - detect.<detector>.<ja|en>.<1|16|64>KiB: one fixed detector (email, phone, Secretlint) on a
//   Japanese or English text of at most that many UTF-8 bytes, with one email address and one
//   phone number per KiB (a redact for the scanner, findings well under the 512 limit);
// - scan.<ja|en>.<1|16|64>KiB: the scanner with the reference host's output profile (ticket-output:
//   the three detectors, all required) on the same texts, each scan with its own 5 s deadline
//   (AbortSignal.timeout, the reference host's request deadline). Every result must be `redact`;
//   a detector that timed out is counted (the timeout rate) and fails the gate;
// - list.page.typical / list.page.max: one list page as the reference host reads it: 100 rows of
//   4 string fields, each field scanned on its own (D2-02c: per row and field), all under one 5 s
//   request deadline. typical: 128 B per field; max: fields of about 2.5 KiB, a page of about
//   1 MiB (the page body limit, 04 §5). After the page, the request signal has no abort listener
//   left (L04);
// - list.page.redacted: the most text one page can make the host scan. The page body limit bounds
//   the response, not the scanned text: a row's text is redacted before the page counts its bytes,
//   and each row has its own DLP budget (04 §5: 64 KiB, 512 findings per run). So a page of 100
//   rows, each with 64 KiB of string fields holding exactly 512 long email addresses, is scanned
//   in full (6.25 MiB) while its redacted fields stay well under 1 MiB. The child checks both: every
//   row within the run's budget, and the page's redacted fields under the page body limit;
// - adversarial.<detector>: the slowest of 13 pathological 64 KiB texts (runs of `@`, digits,
//   dashes, key prefixes, PEM headers, URLs with credentials, …) for each detector, 20 runs each.
//   The maximum is checked against the per-detector deadline (04 §5: 2 s) with a margin;
// - memory: the heap after gc() around two rounds of 1000 scans of 64 KiB (each under a request
//   deadline that is cleared when the scan ends, as the reference host does), and two rounds of 1000
//   scans whose required detector never answers, each with a 1 ms deadline (every one blocked with
//   `timeout`; no listener left on any signal). The heap may grow less than 1 MiB between the
//   rounds (08 §2 memory; not a proof of the absence of leaks).
//
// Any unexpected result, unhandled rejection, or a child that runs over its time limit fails the
// gate. The timings depend on the machine; the budgets keep a wide margin for CI runners.
//
// Usage: node scripts/bench-dlp.mjs [--runs N] [--samples N] [--raw <file>] [--json <file>]   (exit 1 on failure)
import { execFileSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { arch, platform } from 'node:os';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const SAMPLES = Number(opt('--samples', '1000'));
const RUNS = Number(opt('--runs', '3'));
const WARMUP = 200;
const LIST_MAX_SAMPLES = 200;
const ADVERSARIAL_RUNS = 20;
const MEMORY_RUNS = 1000;
const CHILD_TIMEOUT_MS = 600_000;
const DEADLINE_MS = 5000;

/** Budgets on every run, in ms (D2-03b fixes them; see the record for the measured values). */
const BUDGETS = Object.freeze({
  /** p99 of one detector on 64 KiB. */
  detect64: 20,
  /** p99 of the scanner (three detectors) on 64 KiB. */
  scan64: 50,
  /** p99 of a list page of about 1 MiB of string fields (400 scans). */
  listMax: 500,
  /** p99 of the page that scans the most: 100 rows × 64 KiB, 512 findings each (400 scans). */
  listRedacted: 1500,
  /** The slowest pathological 64 KiB text of one detector: a tenth of its 2 s deadline (04 §5). */
  adversarial: 200,
});
/** Heap growth allowed between the first and the second 1000 scans, in bytes. */
const MEMORY_GROWTH_LIMIT = 1024 * 1024;

if (args.includes('--child')) await child();
else parent();

function parent() {
  const self = fileURLToPath(import.meta.url);
  const runs = [];
  const failures = [];
  for (let i = 0; i < RUNS; i++) {
    let out;
    try {
      out = execFileSync(process.execPath, ['--expose-gc', self, '--child', '--samples', String(SAMPLES)], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
    } catch (e) {
      failures.push(`run ${i + 1}: child failed (${e.signal ?? `exit ${e.status}`})`);
      continue;
    }
    runs.push(JSON.parse(out));
  }
  const summary = { node: process.version, platform: platform(), arch: arch(), runs: runs.length, samples: SAMPLES, warmup: WARMUP, budgets: BUDGETS, scenarios: {}, checks: runs.map((r) => r.checks), memory: runs.map((r) => r.memory) };
  for (const [i, run] of runs.entries()) {
    const n = i + 1;
    for (const [name, s] of Object.entries(run.scenarios)) {
      const stats = statsOf(s.samples);
      (summary.scenarios[name] ??= { detail: s.detail, runs: [] }).runs.push(stats);
      const budget = budgetOf(name);
      const value = name.startsWith('adversarial.') ? stats.max : stats.p99;
      if (budget !== undefined && !(value <= budget)) failures.push(`run ${n}: ${name} ${name.startsWith('adversarial.') ? 'max' : 'p99'} ${value} ms > ${budget} ms`);
    }
    for (const f of run.checks.failures) failures.push(`run ${n}: ${f}`);
    for (const [name, m] of Object.entries(run.memory)) {
      if (!(m.secondRunsHeapGrowth < MEMORY_GROWTH_LIMIT)) failures.push(`run ${n}: memory ${name}: heap grew ${m.secondRunsHeapGrowth} B over the second ${MEMORY_RUNS} scans`);
    }
  }
  const expected = ['detect.email.ja.64KiB', 'scan.en.64KiB', 'list.page.max', 'list.page.redacted', 'adversarial.secretlint'];
  for (const name of expected) if (runs.length > 0 && summary.scenarios[name] === undefined) failures.push(`${name} was not measured`);
  summary.failures = failures;
  console.log(JSON.stringify(summary, null, 2));
  const raw = opt('--raw');
  if (raw !== undefined) {
    const rawOut = { node: summary.node, platform: summary.platform, arch: summary.arch, unit: 'ms', samples: SAMPLES, warmup: WARMUP, runs: runs.map((r) => Object.fromEntries(Object.entries(r.scenarios).map(([k, s]) => [k, s.samples]))) };
    writeFileSync(raw, `${JSON.stringify(rawOut)}\n`);
  }
  const json = opt('--json');
  if (json !== undefined) writeFileSync(json, `${JSON.stringify(summary, null, 2)}\n`);
  if (failures.length > 0 || runs.length !== RUNS) {
    console.error(`bench:dlp: FAIL\n- ${failures.join('\n- ')}`);
    process.exit(1);
  }
  console.error('bench:dlp: ok');
}

/** The budget of a scenario, or undefined if it is only recorded. */
function budgetOf(name) {
  if (/^detect\.[a-z]+\.(ja|en)\.64KiB$/.test(name)) return BUDGETS.detect64;
  if (/^scan\.(ja|en)\.64KiB$/.test(name)) return BUDGETS.scan64;
  if (name === 'list.page.max') return BUDGETS.listMax;
  if (name === 'list.page.redacted') return BUDGETS.listRedacted;
  if (name.startsWith('adversarial.')) return BUDGETS.adversarial;
  return undefined;
}

function statsOf(samples) {
  const t = Float64Array.from(samples).sort();
  const q = (p) => round(t[Math.min(t.length - 1, Math.ceil(p * t.length) - 1)]);
  return { n: t.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: round(t[t.length - 1]) };
}

function round(ms) {
  return Math.round(ms * 1e4) / 1e4;
}

/** Repeats `unit` (then `pad`) while the text stays at most `bytes` UTF-8 bytes. */
function fill(unit, bytes, pad = ' ') {
  let s = '';
  while (Buffer.byteLength(s) + Buffer.byteLength(unit) <= bytes) s += unit;
  while (Buffer.byteLength(s) + Buffer.byteLength(pad) <= bytes) s += pad;
  return s;
}

async function child() {
  let unhandled = 0;
  process.on('unhandledRejection', () => { unhandled += 1; });
  if (typeof globalThis.gc !== 'function') throw new Error('run with --expose-gc');
  const gc = () => { globalThis.gc(); globalThis.gc(); };
  // AbortSignal.timeout's timers do not keep the process alive; a host's server does. Without this,
  // a scan waiting on a detector that never answers would end the process before its deadline.
  const keepAlive = setInterval(() => {}, 1000);

  const { compileDlpProfile, createScanner, DLP_LIMITS } = await import('@accesskit-js/dlp');
  const { emailDetector } = await import('@accesskit-js/dlp-detectors/email');
  const { phoneDetector } = await import('@accesskit-js/dlp-detectors/phone');
  const { secretlintDetector } = await import('@accesskit-js/dlp-secretlint');

  const failures = [];
  const compiled = (doc) => {
    const r = compileDlpProfile(doc);
    if (r.status !== 'ok') throw new Error(`profile: ${r.code}`);
    return r.profile;
  };
  const profile = compiled(JSON.parse(readFileSync(new URL('../examples/reference-host/config/ticket-output.dlp.json', import.meta.url), 'utf8')));
  const detectors = [emailDetector(), phoneDetector(), secretlintDetector()];
  const scanner = createScanner(profile, detectors);
  const context = Object.freeze({ direction: 'output', profileId: profile.profileId });
  const live = new AbortController().signal;

  // About 1 KiB with one email address and one phone number (synthetic values).
  const UNIT = {
    ja: fill('本日の打合せの議事録です。担当者は来週までに資料を準備してください。次回は十二月二十日の予定です。', 900, '。')
      + '連絡先は taro.yamada@example.co.jp、電話は 03-1234-5678 です。\n',
    en: fill('Minutes of the meeting. The owner prepares the materials by next week. The next meeting is on December 20. ', 950, ' ')
      + 'Contact taro.yamada@example.com or 03-1234-5678.\n',
  };
  const textOf = (lang, kib) => fill(UNIT[lang], kib * 1024);

  const scenarios = {};
  const measure = async (name, detail, fn, samples = SAMPLES, warmup = WARMUP) => {
    for (let i = 0; i < warmup; i++) await fn();
    const out = new Array(samples);
    for (let i = 0; i < samples; i++) {
      const s = process.hrtime.bigint();
      await fn();
      out[i] = Number(process.hrtime.bigint() - s) / 1e6;
    }
    scenarios[name] = { detail, samples: out };
  };

  // 1. Each detector, then the scanner, on 1/16/64 KiB.
  for (const lang of ['ja', 'en']) {
    for (const kib of [1, 16, 64]) {
      const text = textOf(lang, kib);
      const bytes = Buffer.byteLength(text);
      for (const d of detectors) {
        const first = await d.port.detect(text, context, live);
        if (first.status !== 'ok') failures.push(`detect.${d.id}.${lang}.${kib}KiB: ${first.status}`);
        await measure(`detect.${d.id}.${lang}.${kib}KiB`, `${bytes} B, ${first.findings?.length ?? 0} findings`, async () => {
          const r = await d.port.detect(text, context, live);
          if (r.status !== 'ok') throw new Error(`detect ${d.id}: ${r.status}`);
        });
      }
      let timeouts = 0;
      let unexpected = 0;
      await measure(`scan.${lang}.${kib}KiB`, `${bytes} B, ticket-output (3 required detectors), a ${DEADLINE_MS} ms deadline per scan`, async () => {
        const r = await scanner.scan(text, { signal: AbortSignal.timeout(DEADLINE_MS) });
        if (r.status !== 'redact') {
          unexpected++;
          if (r.evidence?.detectors?.some((x) => x.status === 'timeout')) timeouts++;
        }
      });
      if (timeouts > 0 || unexpected > 0) failures.push(`scan.${lang}.${kib}KiB: ${unexpected} results not redact, ${timeouts} with a timeout`);
    }
  }

  // 2. A list page: 100 rows × 4 string fields, each scanned on its own under one request deadline.
  const listeners = [];
  const short = { ja: '本日の打合せで次回の日程を確認しました。', en: 'The team confirmed the date of the next meeting. ' };
  const page = (fieldBytes) => Array.from({ length: 100 }, (_, row) => Array.from({ length: 4 }, (_, f) => {
    const lang = (row + f) % 2 === 0 ? 'ja' : 'en';
    const field = fill(fieldBytes === 128 ? short[lang] : UNIT[lang], fieldBytes);
    if (field.trim() === '' || Buffer.byteLength(field) !== fieldBytes) throw new Error('Invalid DLP page fixture');
    return field;
  }));
  for (const [name, fieldBytes, samples] of [['list.page.typical', 128, SAMPLES], ['list.page.max', 2600, LIST_MAX_SAMPLES]]) {
    const rows = page(fieldBytes);
    const total = rows.flat().reduce((n, t) => n + Buffer.byteLength(t), 0);
    let bad = 0;
    await measure(name, `100 rows × 4 fields, ${total} B of string fields, 400 scans under one ${DEADLINE_MS} ms deadline`, async () => {
      const signal = AbortSignal.timeout(DEADLINE_MS);
      for (const row of rows) {
        for (const field of row) {
          const r = await scanner.scan(field, { signal });
          if (r.status !== 'redact' && r.status !== 'allow') bad++;
        }
      }
      listeners.push(getEventListeners(signal, 'abort').length);
    }, samples, Math.min(WARMUP, samples));
    if (bad > 0) failures.push(`${name}: ${bad} scans neither allow nor redact`);
  }
  // The page that scans the most (see the header): 100 rows × 4 fields of 16 KiB, each field 128
  // lines of 128 B with one long email address (a redact; 512 findings per row, the run's limit).
  // DLP_LIMITS equals the enforcement's per-run DLP_REQUEST_LIMITS (a test keeps them equal).
  {
    const email = `${'r'.repeat(48)}.${'s'.repeat(14)}@${'m'.repeat(44)}.example`;
    const line = { ja: `宛先 ${email}.jp`, en: `to ${email}.com` };
    const UNIT_BYTES = 128;
    const unitOf = (lang) => {
      const u = `${line[lang]}${' '.repeat(UNIT_BYTES - 1 - Buffer.byteLength(line[lang]))}\n`;
      if (Buffer.byteLength(u) !== UNIT_BYTES) throw new Error(`list.page.redacted: a ${lang} line of ${Buffer.byteLength(u)} B`);
      return u;
    };
    const fieldBytes = DLP_LIMITS.textBytes / 4;
    const fields = { ja: unitOf('ja').repeat(fieldBytes / UNIT_BYTES), en: unitOf('en').repeat(fieldBytes / UNIT_BYTES) };
    const rows = Array.from({ length: 100 }, (_, row) => Array.from({ length: 4 }, (_, f) => fields[(row + f) % 2 === 0 ? 'ja' : 'en']));
    // The page as the host would build it: per row, the run's budget; per page, the redacted fields.
    let scanned = 0;
    let redacted = 0;
    for (const [i, row] of rows.entries()) {
      let bytes = 0;
      let found = 0;
      for (const field of row) {
        const r = await scanner.scan(field, { signal: new AbortController().signal });
        if (r.status !== 'redact') throw new Error(`list.page.redacted: row ${i}: ${r.status}`);
        bytes += Buffer.byteLength(field);
        found += r.evidence.findingCount;
        let out = 0;
        let at = 0;
        for (const [a, b] of r.ranges) { out += Buffer.byteLength(field.slice(at, a)) + Buffer.byteLength(profile.mask); at = b; }
        redacted += out + Buffer.byteLength(field.slice(at));
      }
      if (bytes > DLP_LIMITS.textBytes || found > DLP_LIMITS.findings) failures.push(`list.page.redacted: row ${i} is over the run's DLP budget (${bytes} B, ${found} findings)`);
      if (i === 0 && found !== DLP_LIMITS.findings) failures.push(`list.page.redacted: a row has ${found} findings, not ${DLP_LIMITS.findings}`);
      scanned += bytes;
    }
    if (!(redacted < 1024 * 1024)) failures.push(`list.page.redacted: the redacted fields are ${redacted} B, over the page body limit`);
    let bad = 0;
    await measure('list.page.redacted', `100 rows × 4 fields, ${scanned} B scanned (${DLP_LIMITS.findings} findings per row), ${redacted} B of redacted fields, 400 scans under one ${DEADLINE_MS} ms deadline`, async () => {
      const signal = AbortSignal.timeout(DEADLINE_MS);
      for (const row of rows) {
        for (const field of row) {
          const r = await scanner.scan(field, { signal });
          if (r.status !== 'redact') bad++;
        }
      }
      listeners.push(getEventListeners(signal, 'abort').length);
    }, LIST_MAX_SAMPLES, Math.min(WARMUP, LIST_MAX_SAMPLES));
    if (bad > 0) failures.push(`list.page.redacted: ${bad} scans not redact`);
  }
  const leftListeners = listeners.reduce((n, x) => n + x, 0);
  if (leftListeners !== 0) failures.push(`list pages left ${leftListeners} abort listeners on their request signals`);

  // 3. Pathological 64 KiB texts: the slowest per detector.
  const K64 = 64 * 1024;
  const j = (...p) => p.join('');
  const adversarial = {
    atRun: fill('a@', K64), atDots: fill('a.b.c.d.e.f.g.h@', K64), longLocal: `${'a'.repeat(K64 - 20)}@example.test`,
    digits: fill('0', K64), phones: fill('03-1234-5678 ', K64), plus: fill('+81 ', K64), fullWidthPhones: fill('０３－１２３４－５６７８　', K64),
    base64: fill('QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo', K64), keyIdPrefix: fill(j('AK', 'IA', 'ABCDEFGHIJKLMNOP '), K64), pemHeaders: fill(j('-----BEGIN ', 'RSA PRIVATE KEY-----\n'), K64),
    passwordAssign: fill('password=hunter2xx ', K64), basicAuthUrls: fill(j('https://', 'user:pass', '@host.example.test/ '), K64), slackPrefix: fill(j('xo', 'xb-'), K64),
  };
  const slowest = {};
  for (const d of detectors) {
    let worst = { text: '', ms: -1 };
    const all = [];
    for (const [k, text] of Object.entries(adversarial)) {
      await d.port.detect(text, context, live);
      for (let i = 0; i < ADVERSARIAL_RUNS; i++) {
        const s = process.hrtime.bigint();
        const r = await d.port.detect(text, context, live);
        const ms = Number(process.hrtime.bigint() - s) / 1e6;
        if (r.status !== 'ok') failures.push(`adversarial.${d.id}.${k}: ${r.status}`);
        all.push(ms);
        if (ms > worst.ms) worst = { text: k, ms };
      }
    }
    slowest[d.id] = worst.text;
    scenarios[`adversarial.${d.id}`] = { detail: `13 texts of 64 KiB × ${ADVERSARIAL_RUNS}; slowest: ${worst.text}`, samples: all };
  }

  // 4. Memory and listeners: 1000 scans of 64 KiB, and 1000 scans whose required detector never answers.
  const heap = () => process.memoryUsage().heapUsed;
  const memory = {};
  const rounds = async (name, fn) => {
    gc();
    const baseline = heap();
    for (let i = 0; i < MEMORY_RUNS; i++) await fn();
    gc();
    const afterFirst = heap();
    for (let i = 0; i < MEMORY_RUNS; i++) await fn();
    gc();
    const afterSecond = heap();
    memory[name] = { baseline, afterFirst, afterSecond, secondRunsHeapGrowth: afterSecond - afterFirst };
  };
  const text64 = textOf('ja', 64);
  // The request's deadline as the reference host keeps it (E1-02): a timer cleared when the request
  // ends. An AbortSignal.timeout stays alive (about 0.7 KB) until it fires, whether or not the scan
  // has ended (measured in D2-03b): with one per scan, the heap here would measure pending deadlines,
  // not the scanner.
  await rounds('scan.64KiB', async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('deadline', 'TimeoutError')), DEADLINE_MS);
    try {
      const r = await scanner.scan(text64, { signal: controller.signal });
      if (r.status !== 'redact') failures.push(`memory scan: ${r.status}`);
    } finally {
      clearTimeout(timer);
    }
  });
  const hangProfile = compiled({ profileId: 'bench-hang', revision: 1, direction: 'output', detectors: [{ id: 'hang', version: '1', required: true }], classifications: { 'contact.email': 'redact' }, mask: '[REDACTED]' });
  const hang = createScanner(hangProfile, [Object.freeze({ id: 'hang', version: '1', port: Object.freeze({ detect: () => new Promise(() => {}) }) })]);
  let hangBad = 0;
  let hangListeners = 0;
  await rounds('scan.hung', async () => {
    const signal = AbortSignal.timeout(1);
    const r = await hang.scan('abc', { signal });
    if (r.status !== 'blocked' || r.reasonCode !== 'DETECTOR_FAILED' || r.evidence.detectors[0].status !== 'timeout') hangBad++;
    hangListeners += getEventListeners(signal, 'abort').length;
  });
  if (hangBad > 0) failures.push(`${hangBad} hung scans were not blocked with a timeout`);
  if (hangListeners > 0) failures.push(`hung scans left ${hangListeners} abort listeners`);
  if (unhandled > 0) failures.push(`${unhandled} unhandled rejections`);

  clearInterval(keepAlive);
  process.stdout.write(JSON.stringify({ scenarios, memory, checks: { failures, slowest, listListenersLeft: leftListeners, hungScans: 2 * MEMORY_RUNS, hungListenersLeft: hangListeners } }));
}
