// ADR-008 / ADR-064. Verification only, for a controlled English corpus.
// Presidio never supplies output bytes. Its two services must agree on every replacement.
import { DLP_LIMITS } from '@accesskit-js/dlp';
import { codePointRangeToUtf16 } from '../../../test/support/offsets.ts';
import { parseStrictJson } from '@accesskit-js/gateway/json';

const classes = new Map([['PERSON', 'person.name'], ['EMAIL_ADDRESS', 'contact.email'], ['PHONE_NUMBER', 'contact.phone']]);
const failure = status => ({ status, code: 'PRESIDIO_UNAVAILABLE' });
const invalid = () => { throw new Error('Invalid Presidio response'); };
const maxBytes = 256 * 1024;
const local = url => typeof url === 'string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url) &&
  Number(url.split(':').at(-1)) <= 65535;

async function readJson(response, signal) {
  const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  const length = response.headers.get('content-length');
  if (response.status !== 200 || response.redirected || type !== 'application/json' ||
      (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes))) {
    void response.body?.cancel().catch(() => {});
    return invalid();
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const chunks = [];
  let total = 0;
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (!(value instanceof Uint8Array) || chunks.length >= 1024 || (total += value.length) > maxBytes) return invalid();
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
    const parsed = parseStrictJson(bytes, { maxDepth: 8, maxNodes: 16384 });
    if (parsed.status !== 'ok') return invalid();
    return parsed.value;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

export function presidioDetector({ analyzerUrl, anonymizerUrl, language, fetchImpl,
  entities = ['PERSON'], timeoutMs = 300 }) {
  if (!local(analyzerUrl) || !local(anonymizerUrl) || analyzerUrl === anonymizerUrl ||
      typeof fetchImpl !== 'function' || language !== 'en' || !Array.isArray(entities) ||
      !entities.length || new Set(entities).size !== entities.length || ![...entities].every(k => classes.has(k)) ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300) throw new TypeError('Invalid local Presidio configuration');
  const requested = Object.freeze([...entities]);
  const id = 'presidio';
  const version = 'en-1-' + [...requested].sort().join('-').toLowerCase();

  async function inspect(text, signal, deadline) {
    async function post(url, payload) {
      signal.throwIfAborted();
      if (performance.now() >= deadline) return invalid();
      const response = await fetchImpl(url, {
        method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload), signal,
      });
      if (signal.aborted) {
        void response.body?.cancel().catch(() => {});
        return invalid();
      }
      return readJson(response, signal);
    }

    const result = await post(analyzerUrl + '/analyze', { text, language, score_threshold: 0.4, entities: requested });
    if (!Array.isArray(result) || result.length > DLP_LIMITS.findings) return invalid();
    const spans = result.map(item => {
      if (Object.keys(item).some(k => !['entity_type', 'start', 'end', 'score', 'analysis_explanation'].includes(k))) return invalid();
      const { entity_type, start, end, score } = item;
      if (!requested.includes(entity_type) || !Number.isFinite(score) || score < 0.4 || score > 1) return invalid();
      const range = codePointRangeToUtf16(text, start, end);
      if (!range) return invalid();
      return { entity_type, start, end, score, range };
    }).sort((a, b) => a.start - b.start);
    if (!spans.length) return { status: 'ok', findings: [] };

    let previous = 0;
    let expected = '';
    let shift = 0;
    const replacements = [];
    const findings = [];
    const analyzer_results = [];
    for (const { entity_type, start, end, score, range } of spans) {
      if (range[0] < previous) return invalid();
      const marker = '<' + entity_type + '>';
      replacements.push({ entity_type, start: start + shift, end: start + shift + marker.length, text: marker });
      shift += marker.length - (end - start);
      expected += text.slice(previous, range[0]) + marker;
      previous = range[1];
      findings.push({ detectorId: id, detectorVersion: version, classification: classes.get(entity_type),
        start: range[0], end: range[1], score });
      analyzer_results.push({ entity_type, start, end, score });
    }
    expected += text.slice(previous);
    const answer = await post(anonymizerUrl + '/anonymize', { text, analyzer_results });
    if (expected === text || answer?.text !== expected || Object.keys(answer).length !== 2 ||
        !Array.isArray(answer.items) || answer.items.length !== replacements.length) return invalid();
    answer.items.sort((a, b) => a.start - b.start);
    for (const [i, replacement] of replacements.entries()) {
      const item = answer.items[i];
      if (item.operator !== 'replace' || Object.keys(item).length !== 5 ||
          Object.keys(replacement).some(k => item[k] !== replacement[k])) return invalid();
    }
    return { status: 'ok', findings };
  }

  async function detect(text, _context, request) {
    if (typeof text !== 'string' || !text.isWellFormed() || text.length > DLP_LIMITS.textBytes ||
        new TextEncoder().encode(text).length > DLP_LIMITS.textBytes) return failure('unsupported');
    if (!request || request.aborted) return failure('error');
    // A single monotonic deadline spans both requests and both response bodies. Even an
    // injected fetch that ignores abort cannot hold the scanner past this detector's deadline.
    const controller = new AbortController();
    const deadline = performance.now() + timeoutMs;
    const { promise, resolve } = Promise.withResolvers();
    const abort = () => { resolve(failure('error')); controller.abort(); };
    const timer = setTimeout(() => { resolve(failure('timeout')); controller.abort(); }, timeoutMs);
    try {
      request.addEventListener('abort', abort, { once: true });
      const result = await Promise.race([promise, inspect(text, controller.signal, deadline).catch(() => failure('error'))]);
      if (request.aborted) return failure('error');
      return performance.now() >= deadline ? failure('timeout') : result;
    } finally {
      clearTimeout(timer);
      request.removeEventListener('abort', abort);
    }
  }
  return Object.freeze({ id, version, port: Object.freeze({ detect }) });
}

// Compatibility with the existing reference host's final veto on the writable title.
// A finding can only withhold the already sealed response. Never forward remote content.
export function ticketProvider(config) {
  const { port } = presidioDetector({ ...config, entities: ['PERSON'] });
  return Object.freeze({
    async anonymizeText(text, signal) {
      const r = await port.detect(text, { direction: 'output', profileId: 'ticket-title' }, signal);
      if (r.status !== 'ok') return { ok: false };
      return { ok: true, value: { entitiesDetected: r.findings.length, anonymizedText: r.findings.length ? '' : text } };
    },
  });
}
