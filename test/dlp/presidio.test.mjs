// V2-17: no network. Check both services' wire contracts and the actual scanner policy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileDlpProfile, createScanner, DLP_LIMITS } from '@accesskit-js/dlp';
import { emailDetector } from '@accesskit-js/dlp-detectors/email';
import { presidioDetector, ticketProvider } from '../../examples/reference-host/test/presidio-detector.mjs';

const config = { analyzerUrl: 'http://127.0.0.1:1', anonymizerUrl: 'http://127.0.0.1:2', language: 'en' };
const signal = () => new AbortController().signal;
const text = '📦 Alice Johnson';
const span = { start: 2, end: 15, entity_type: 'PERSON', score: 0.85 };
const replaced = { start: 2, end: 10, entity_type: 'PERSON', operator: 'replace', text: '<PERSON>' };
const answer = { text: '📦 <PERSON>', items: [replaced] };
const context = { direction: 'output', profileId: 'synthetic' };
const detect = (fetchImpl, options = {}, input = text, request = signal()) =>
  presidioDetector({ ...config, fetchImpl, ...options }).port.detect(input, context, request);

test('V2-17: controlled language, pinned entity set, loopback only, bounded input and timeout', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return Response.json([]); };
  for (const bad of [
    { language: 'ja' }, { language: 'mixed' }, { language: undefined }, { entities: [] },
    { entities: ['OTHER'] }, { entities: ['PERSON', 'PERSON'] }, { analyzerUrl: 'https://example.invalid' },
    { anonymizerUrl: config.analyzerUrl }, { analyzerUrl: config.analyzerUrl + '/path' },
    { timeoutMs: 0 }, { timeoutMs: 301 }, { timeoutMs: NaN }, { fetchImpl: undefined },
  ]) assert.throws(() => presidioDetector({ ...config, fetchImpl, ...bad }), TypeError);
  for (const input of [null, '\ud800', 'a'.repeat(DLP_LIMITS.textBytes + 1), '📦'.repeat(16385)]) {
    assert.equal((await detect(fetchImpl, {}, input)).status, 'unsupported');
  }
  assert.equal((await detect(fetchImpl, {}, text, AbortSignal.abort())).status, 'error');
  assert.equal(calls, 0);
  assert.deepEqual(await detect(fetchImpl), { status: 'ok', findings: [] });
  assert.equal(calls, 1);
});

test('V2-17: send only the text and the required wire fields, convert code points, never return remote text', async () => {
  const seen = [];
  const entities = ['PERSON'];
  const detector = presidioDetector({ ...config, entities, fetchImpl: async (url, init) => {
    seen.push([url, init]);
    return Response.json(seen.length === 1 ? [{ ...span, analysis_explanation: null }] : answer);
  } });
  entities.push('EMAIL_ADDRESS');
  const result = await detector.port.detect(text, context, signal());
  assert.deepEqual(result, { status: 'ok', findings: [{
    detectorId: detector.id, detectorVersion: detector.version, classification: 'person.name',
    start: 3, end: 16, score: 0.85,
  }] });
  assert.deepEqual(seen.map(([url]) => url), [config.analyzerUrl + '/analyze', config.anonymizerUrl + '/anonymize']);
  assert.deepEqual(JSON.parse(seen[0][1].body), { language: 'en', entities: ['PERSON'], score_threshold: 0.4, text });
  assert.deepEqual(JSON.parse(seen[1][1].body), { text, analyzer_results: [span] });
  for (const [, init] of seen) {
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.signal, seen[0][1].signal);
  }
  const provider = ticketProvider({ ...config, fetchImpl: async url => Response.json(url.endsWith('/analyze') ? [span] : answer) });
  assert.deepEqual(await provider.anonymizeText(text, signal()), { ok: true, value: { entitiesDetected: 1, anonymizedText: '' } });
});

test('V2-17: invalid span, unknown entity, too many findings and inconsistent replacements fail closed', async () => {
  for (const body of [
    null, {}, [null], [span, span], Array(DLP_LIMITS.findings + 1).fill(span),
    ...[{ entity_type: 'PHONE_NUMBER' }, { start: -1 }, { end: 16 }, { end: 2 }, { end: 4.5 },
      { score: 0.39 }, { score: 1.1 }, { score: '1' }, { extra: true }].map(edit => [{ ...span, ...edit }]),
  ]) {
    let calls = 0;
    const r = await detect(async () => { calls++; return Response.json(body); });
    assert.deepEqual(r, { status: 'error', code: 'PRESIDIO_UNAVAILABLE' });
    assert.equal(calls, 1);
  }
  for (const body of [null, {}, { ...answer, text }, { ...answer, text: 'replacement' },
    { ...answer, items: [] }, { ...answer, items: [{ ...replaced, start: 0 }] },
    { ...answer, items: [{ ...replaced, operator: 'keep' }] }]) {
    const r = await detect(async url => Response.json(url.endsWith('/analyze') ? [span] : body));
    assert.equal(r.status, 'error');
  }
});

test('V2-17: transport, duplicate keys, encoding, JSON, depth and response byte bounds apply to both endpoints', async () => {
  const headers = { 'content-type': 'application/json' };
  for (const endpoint of ['/analyze', '/anonymize']) {
    for (const reply of [
      () => { throw new Error(text); }, () => new Response('', { status: 503 }),
      () => Response.redirect('https://example.invalid/'), () => new Response('[]'),
      () => new Response('bad', { headers }), () => new Response(new Uint8Array([255]), { headers }),
      () => new Response('[{"start":1,"start":2,"end":15,"entity_type":"PERSON","score":1}]', { headers }),
      () => new Response('['.repeat(12) + ']'.repeat(12), { headers }),
      () => new Response('[]', { headers: { ...headers, 'content-length': '300000' } }),
      () => new Response(' '.repeat(262145) + '[]', { headers }),
    ]) {
      const r = await detect(async url => url.endsWith(endpoint) ? reply() : Response.json([span]));
      assert.deepEqual(r, { status: 'error', code: 'PRESIDIO_UNAVAILABLE' });
    }
  }
});

test('V2-17: cancellation wins even if fetch ignores abort, body stalls are cancelled, no follow-up request', async () => {
  const controller = new AbortController();
  const late = Promise.withResolvers();
  let calls = 0;
  const pending = detect(async () => { calls++; return late.promise; }, {}, text, controller.signal);
  controller.abort();
  assert.equal((await pending).status, 'error');
  late.resolve(Response.json([span]));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; } });
  const r = await detect(async () => new Response(stream, { headers: { 'content-type': 'application/json' } }), { timeoutMs: 20 });
  assert.equal(r.status, 'timeout');
  assert.equal(cancelled, true);
});

function scanWith(detector, required, metrics) {
  const registrations = [emailDetector(), ...(detector ? [detector] : [])];
  const spec = compileDlpProfile({
    profileId: 'inspection', revision: 1, direction: 'output', mask: '***',
    detectors: registrations.map(({ id, version }) => ({ id, version, required: id === 'email' || required })),
    classifications: { 'contact.email': 'redact', 'person.name': 'block' },
  });
  assert.equal(spec.status, 'ok');
  return createScanner(spec.profile, registrations, { metrics });
}

test('V2-17: explicit optional timeout records a skip, required refuses, fixed checks still run without external inspection', async () => {
  const events = [];
  const metrics = { increment(name, labels) { events.push({ name, labels }); } };
  let calls = 0;
  const detector = presidioDetector({ ...config, timeoutMs: 20, fetchImpl: () => { calls++; return new Promise(() => {}); } });
  const input = 'sample@example.com';
  for (const kind of ['required', 'optional', 'none']) {
    const scanner = scanWith(kind === 'none' ? undefined : detector, kind === 'required', metrics);
    const r = await scanner.scan(input, { signal: AbortSignal.timeout(2000) });
    if (kind === 'required') {
      assert.equal(r.reasonCode, 'DETECTOR_FAILED');
      assert.ok(!('text' in r));
    } else {
      assert.equal(r.status, 'redact');
      assert.equal(r.text, '***');
    }
    assert.deepEqual(r.evidence.skipped, kind === 'optional' ? ['presidio'] : []);
    assert.ok(!JSON.stringify([events, r.evidence]).includes(input));
  }
  assert.equal(calls, 2);
  assert.equal(events.filter(e => e.labels.detectorId === 'presidio' && e.labels.outcome === 'timeout').length, 2);
});
