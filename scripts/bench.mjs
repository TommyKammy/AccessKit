// Performance and memory gate (E1-04; 08 §2 性能の仮目標, 08 §4 D1/E1). Run through
// `pnpm run bench`, which first builds the packages (tsc -b).
//
// The parent starts three independent child processes (`node --expose-gc`), one after the other,
// and checks each one against the budgets. A child measures every scenario with a warm-up and then
// `--samples` timed runs (default 1000; 08 §2: warm measurements, at least three independent runs):
//
// - authorize.hot*: the compiled typical policy of 08 §2 (32 rules, 4 conditions each, all rules
//   candidates), one request with input validation (CASL provider). Budget p95 ≤ 1 ms; p99 recorded.
// - projectRead.10KiB: projection of a registered DTO of about 10 KiB (D1). Budget p95 ≤ 2 ms.
// - protectRead.10KiB, enforceRead.10KiB, enforceWrite.respond, enforceRead.max: recorded, no budget.
//   enforceRead.10KiB is the full read of a host: a request-scoped controller with a deadline, an
//   async load and final check, a metrics port, and the evidence serialized as a log line. enforceRead.max seals
//   a response of about 1 MiB (the default and maximum output bound, 04 §5).
//
// Memory (08 §2 memory; not a proof of the absence of leaks): for the AuthZ profile (authorize) and
// the JSON protection profile (enforceRead), the heap and RSS after gc() at the baseline, after
// 1000 consecutive runs, and after a second 1000 runs. A run that kept 1 KiB would grow the heap by
// about 1 MiB between the first and the second 1000 runs: that growth must stay under 1 MiB. Also
// the peak with 64 parallel enforceRead.max runs (the parallel bound of a host) and the memory after
// two such batches and cleanup: no response buffer and under 1 MiB of heap may stay.
//
// Any failed result, unhandled exception or rejection, or a child that runs over its time limit
// fails the gate. The timings depend on the machine; they are not a budget for every environment.
//
// Usage: node scripts/bench.mjs [--runs N] [--samples N] [--raw <file>] [--json <file>]   (exit 1 on failure)
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const SAMPLES = Number(opt('--samples', '1000'));
const RUNS = Number(opt('--runs', '3'));
const WARMUP = 1000;
const MEMORY_RUNS = 1000;
const PARALLEL = 64;
const CHILD_TIMEOUT_MS = 600_000;

/** 08 §2 budgets on the p95 of every run, in ms. */
const BUDGETS = Object.freeze({ 'authorize.hot': 1, 'authorize.hot.halfDynamic': 1, 'projectRead.10KiB': 2 });
/** Heap growth allowed between the first and the second 1000 runs, in bytes. */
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
      out = execFileSync(process.execPath, ['--expose-gc', self, '--child', '--samples', String(SAMPLES)], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
    } catch (e) {
      failures.push(`run ${i + 1}: child failed (${e.signal ?? `exit ${e.status}`})`);
      continue;
    }
    runs.push(JSON.parse(out));
  }
  const summary = { node: process.version, platform: platform(), osRelease: release(), arch: arch(), runs: runs.length, samples: SAMPLES, warmup: WARMUP, scenarios: {}, memory: runs.map((r) => r.memory) };
  for (const [i, run] of runs.entries()) {
    for (const [name, s] of Object.entries(run.scenarios)) {
      const stats = statsOf(s.samples);
      (summary.scenarios[name] ??= { budgetP95Ms: BUDGETS[name] ?? null, detail: s.detail, runs: [] }).runs.push(stats);
      if (BUDGETS[name] !== undefined && !(stats.p95 <= BUDGETS[name])) failures.push(`run ${i + 1}: ${name} p95 ${stats.p95} ms > ${BUDGETS[name]} ms`);
    }
    for (const [profile, m] of Object.entries(run.memory)) {
      if (m.secondRunsHeapGrowth !== undefined && !(m.secondRunsHeapGrowth < MEMORY_GROWTH_LIMIT)) failures.push(`run ${i + 1}: ${profile} heap grew ${m.secondRunsHeapGrowth} B over the second ${MEMORY_RUNS} runs`);
    }
    const p = run.memory.parallelMax;
    if (!(p.retainedArrayBuffers < p.responseBytes)) failures.push(`run ${i + 1}: ${p.retainedArrayBuffers} B of response buffers kept after two parallel batches`);
    if (!(p.retainedHeap < MEMORY_GROWTH_LIMIT)) failures.push(`run ${i + 1}: heap kept ${p.retainedHeap} B after two parallel batches`);
  }
  for (const name of Object.keys(BUDGETS)) if (runs.length > 0 && summary.scenarios[name] === undefined) failures.push(`${name} was not measured`);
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
    console.error(`bench: FAIL\n- ${failures.join('\n- ')}`);
    process.exit(1);
  }
  console.error('bench: ok');
}

function statsOf(samples) {
  const t = Float64Array.from(samples).sort();
  const q = (p) => round(t[Math.min(t.length - 1, Math.ceil(p * t.length) - 1)]);
  return { n: t.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: round(t[t.length - 1]) };
}

function round(ms) {
  return Math.round(ms * 1e4) / 1e4;
}

async function child() {
  let unhandled = 0;
  process.on('unhandledRejection', () => { unhandled += 1; });
  if (typeof globalThis.gc !== 'function') throw new Error('run with --expose-gc');
  const gc = () => { globalThis.gc(); globalThis.gc(); };

  const { authorize, compilePolicy } = await import('@accesskit-js/core');
  const { createCaslProvider } = await import('@accesskit-js/provider-casl');
  const { compileProtectionProfile, projectRead, protectRead } = await import('@accesskit-js/protector-json');
  const { enforceRead, enforceWrite } = await import('@accesskit-js/enforcement');
  const { catalog, catalogRef, policy } = await import('../test/support/fixtures.mjs');
  const { typedCatalog, typedCatalogRef, typedPolicy, typedPolicyRef } = await import('../test/support/typed-catalog.mjs');

  const fail = (what) => {
    throw new Error(`unexpected result: ${what}`);
  };
  const refOf = (p) => ({ id: p.id, revision: p.revision, digest: 'sha256:bench', semanticsVersion: 'strict/1' });

  // 08 §2 typical policy: 4 mandatory denies and 28 grants, 4 conditions each, all candidates.
  const roles = ['employee', 'agent', 'admin', 'auditor'];
  const rule = (i, deny, dynamic) => ({
    id: `${deny ? 'd' : 'g'}${i}`, principalKinds: ['human'], roles: deny ? [] : [roles[i % 4]], action: 'read', subjectType: 'Ticket',
    conditions: [
      { field: 'restricted', op: 'eq', value: deny },
      { field: 'status', op: 'in', values: ['open', 'resolved', `s${i}`] },
      { field: 'priority', op: 'eq', value: deny ? 99 : 1 },
      dynamic(i) ? { field: 'ownerId', op: 'eqPrincipalId' } : { field: 'ownerId', op: 'in', values: ['user-a', `u${i}`] },
    ],
    ...(deny ? {} : { fields: ['id', 'title', 'status'] }),
  });
  const typical = (dynamic) => ({ ...policy, mandatoryDenies: Array.from({ length: 4 }, (_, i) => rule(i, true, () => false)), grants: Array.from({ length: 28 }, (_, i) => rule(i, false, dynamic)) });
  const compileOk = (p, ref, cat, cref) => {
    const r = compilePolicy(p, ref, cat, cref, createCaslProvider());
    if (r.status !== 'ok') fail(`compile ${JSON.stringify(r)}`);
    return r.compiled;
  };
  const hot = compileOk(typical(() => false), refOf(policy), catalog, catalogRef);
  const hotHalf = compileOk(typical((i) => i % 2 === 0), refOf(policy), catalog, catalogRef);
  const hotRequest = {
    principal: { id: 'user-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles, accessEpoch: 'epoch-1' },
    resource: { type: 'Ticket', id: 't1', tenantId: 'org-a', version: 'r1', attributes: { ownerId: 'user-a', restricted: false, status: 'open', priority: 1 } },
    action: 'read', expectedAccessEpoch: 'epoch-1',
  };

  // The typed catalog: every field type; the agent reads all fields but the hard-prohibited one.
  const compiled = compileOk(typedPolicy, typedPolicyRef, typedCatalog, typedCatalogRef);
  const profile = (maxOutputBytes) => {
    const r = compileProtectionProfile(compiled, { profileId: 'bench', revision: 1, resourceType: 'Ticket', action: 'read', mask: '[withheld]', rules: [{ field: 'internalNote', effect: 'mask' }, { field: 'priority', effect: 'remove' }] }, maxOutputBytes === undefined ? undefined : { maxOutputBytes });
    if (r.status !== 'ok') fail(`profile ${JSON.stringify(r)}`);
    return r.protection;
  };
  const protection = profile(undefined);
  const plainProfile = compileProtectionProfile(compiled, { profileId: 'bench-plain', revision: 1, resourceType: 'Ticket', action: 'read', rules: [] });
  if (plainProfile.status !== 'ok') fail('plain profile');
  const principal = { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'], accessEpoch: 'e1' };
  const resource = { type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } };
  const text = 'あいうえおABCDE'.repeat(Math.ceil(10240 / 20)); // multi-byte, about 10 KiB in UTF-8
  const values = { id: 't-1', title: text.slice(0, 3560), status: 'open', internalNote: text.slice(0, 1520), priority: 2, escalated: true, secretKey: 'K' };
  const source = { type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', values };
  const decision = authorize(compiled, { principal, resource, action: 'read', expectedAccessEpoch: 'e1' });
  if (decision.outcome !== 'allow') fail('decision');
  const projected = projectRead(compiled, decision, source);
  if (projected.status !== 'ok') fail('projection');
  const dtoBytes = Buffer.byteLength(JSON.stringify(projected.dto));
  if (dtoBytes < 10 * 1024 || dtoBytes > 11 * 1024) fail(`DTO of ${dtoBytes} B`);

  const big = 'あいうえおABCDE'.repeat(Math.ceil((1024 * 1024) / 20));
  // About 2 UTF-8 bytes per character; leave room for the keys and the other fields under the 1 MiB bound.
  const maxValues = { ...values, title: big.slice(0, Math.floor((1024 * 1024 - 400) / 2)), internalNote: '' };
  const metricsCounts = new Map();
  const metrics = { increment: (name) => { metricsCounts.set(name, (metricsCounts.get(name) ?? 0) + 1); } };
  const logLines = [];
  // A host's request: a controller that the client's disconnect and a deadline abort, and that the
  // host releases when the request ends.
  const withDeadline = async (run) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      return await run(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  };
  const readPlan = (rowValues, prot, signal) => ({
    compiled, protection: prot, resourceId: 't-1', principal, expectedAccessEpoch: 'e1', metrics, signal,
    load: async () => ({ resource, values: rowValues }),
    finalCheck: async () => true,
  });
  const fullRead = () => withDeadline(async (signal) => {
    const r = await enforceRead(readPlan(values, protection, signal));
    if (r.status !== 'deliver') fail(`read ${r.reasonCode}`);
    const bytes = r.response.copyBytes();
    logLines[0] = JSON.stringify({ correlationId: 'c', route: 'GET /tickets/:id', result: r.status, evidence: r.evidence });
    return bytes.length;
  });
  const maxRead = () => withDeadline(async (signal) => {
    const r = await enforceRead(readPlan(maxValues, plainProfile.protection, signal));
    if (r.status !== 'deliver') fail(`max read ${r.reasonCode}`);
    return r.response.copyBytes().length;
  });
  const write = () => withDeadline(async (signal) => {
    const r = await enforceWrite({
      compiled, resourceType: 'Ticket', action: 'update', resourceId: 't-1', principal, expectedAccessEpoch: 'e1', metrics, signal,
      input: { title: values.title, status: 'closed' },
      load: async () => resource,
      commit: async () => ({ status: 'committed', after: { resource: { ...resource, version: '8' }, values: { ...values, status: 'closed' } } }),
      respond: { protection, finalCheck: async () => true },
    });
    if (r.status !== 'committed' || r.response === undefined) fail(`write ${r.status} ${JSON.stringify(r.responseRefused)}`);
    return r.response.copyBytes().length;
  });

  const sealedBytes = await fullRead();
  const maxBytes = await maxRead();
  if (maxBytes < 1000 * 1024) fail(`max response only ${maxBytes} B`);

  const scenarios = {};
  const measure = async (name, detail, fn) => {
    for (let i = 0; i < WARMUP; i++) await fn();
    const samples = new Array(SAMPLES);
    for (let i = 0; i < SAMPLES; i++) {
      const s = process.hrtime.bigint();
      await fn();
      samples[i] = Number(process.hrtime.bigint() - s) / 1e6;
    }
    scenarios[name] = { detail, samples };
  };
  const sync = (fn) => async () => fn();
  await measure('authorize.hot', '32 rules × 4 conditions, CASL, no eqPrincipalId', sync(() => {
    if (authorize(hot, hotRequest).outcome !== 'allow') fail('hot');
  }));
  await measure('authorize.hot.halfDynamic', '32 rules × 4 conditions, CASL, half of the grants eqPrincipalId', sync(() => {
    if (authorize(hotHalf, hotRequest).outcome !== 'allow') fail('hot half');
  }));
  await measure('projectRead.10KiB', `registered DTO of ${dtoBytes} B`, sync(() => {
    if (projectRead(compiled, decision, source).status !== 'ok') fail('project');
  }));
  await measure('protectRead.10KiB', 'projection, mask and remove, sealed bytes', sync(() => {
    if (protectRead(protection, decision, source).status !== 'protected') fail('protect');
  }));
  await measure('enforceRead.10KiB', `request controller and deadline, async load and final check, metrics port, evidence log line; ${sealedBytes} B sealed`, fullRead);
  await measure('enforceWrite.respond', 'validate, commit, then the response (decision on the committed resource, final check, protection)', write);
  await measure('enforceRead.max', `${maxBytes} B sealed (output bound ${1024 * 1024} B)`, maxRead);

  // Memory.
  const mem = () => {
    gc();
    const m = process.memoryUsage();
    return { heapUsed: m.heapUsed, rss: m.rss, external: m.external, arrayBuffers: m.arrayBuffers };
  };
  const memory = {};
  const consecutive = async (name, fn) => {
    const baseline = mem();
    for (let i = 0; i < MEMORY_RUNS; i++) await fn();
    const afterFirst = mem();
    for (let i = 0; i < MEMORY_RUNS; i++) await fn();
    const afterSecond = mem();
    memory[name] = { baseline, afterFirst, afterSecond, secondRunsHeapGrowth: afterSecond.heapUsed - afterFirst.heapUsed };
  };
  await consecutive('authz', sync(() => authorize(hot, hotRequest)));
  await consecutive('jsonProtection', fullRead);
  // The batch runs in its own frame, so that the measuring code keeps no response after it.
  const parallelBatch = async () => {
    const results = await Promise.all(Array.from({ length: PARALLEL }, () => withDeadline((signal) => enforceRead(readPlan(maxValues, plainProfile.protection, signal)))));
    for (const r of results) if (r.status !== 'deliver') fail(`parallel ${r.reasonCode}`);
    const m = process.memoryUsage();
    return { heapUsed: m.heapUsed, rss: m.rss, external: m.external, arrayBuffers: m.arrayBuffers };
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  {
    const baseline = mem();
    const peak = await parallelBatch();
    await settle();
    const afterCleanup = mem();
    const secondPeak = await parallelBatch();
    await settle();
    const afterSecondCleanup = mem();
    memory.parallelMax = {
      parallel: PARALLEL, responseBytes: maxBytes, baseline, peak, afterCleanup, secondPeak, afterSecondCleanup,
      retainedArrayBuffers: afterSecondCleanup.arrayBuffers - baseline.arrayBuffers, retainedHeap: afterSecondCleanup.heapUsed - baseline.heapUsed,
    };
  }

  if (unhandled > 0) fail(`${unhandled} unhandled rejections`);
  process.stdout.write(JSON.stringify({ scenarios, memory, metricsNames: [...metricsCounts.keys()].sort() }));
}
