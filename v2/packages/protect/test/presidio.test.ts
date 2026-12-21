import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PresidioDlpProvider } from '../src/index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('PresidioDlpProvider: 正常系・ショートカット・障害時 Fail-closed', () => {
  it('/analyze が 0 件なら /anonymize の HTTP 往復を完全にスキップする', async () => {
    const calledUrls: string[] = [];
    const provider = new PresidioDlpProvider({
      analyzerUrl: 'http://presidio-analyzer.local',
      anonymizerUrl: 'http://presidio-anonymizer.local',
      fetchImpl: async (input) => {
        calledUrls.push(String(input));
        return jsonResponse([]);
      },
    });

    const res = await provider.anonymizeText('No PII here.', AbortSignal.timeout(1000));
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.anonymizedText, 'No PII here.');
      assert.equal(res.value.entitiesDetected, 0);
    }
    assert.deepEqual(calledUrls, ['http://presidio-analyzer.local/analyze']);
  });

  it('/analyze で PII 検出時は /anonymize を呼び出してマスク済みテキストを返す', async () => {
    const provider = new PresidioDlpProvider({
      analyzerUrl: 'http://presidio-analyzer.local/',
      anonymizerUrl: 'http://presidio-anonymizer.local/',
      fetchImpl: async (input) => {
        if (String(input).endsWith('/analyze')) {
          return jsonResponse([{ entity_type: 'EMAIL_ADDRESS', start: 8, end: 25, score: 0.99 }]);
        }
        return jsonResponse({ text: 'Contact <EMAIL_ADDRESS>.' });
      },
    });

    const res = await provider.anonymizeText('Contact alice@example.com.', AbortSignal.timeout(1000));
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.anonymizedText, 'Contact <EMAIL_ADDRESS>.');
      assert.equal(res.value.entitiesDetected, 1);
    }
  });

  it('HTTP 500・不正 JSON・タイムアウト・事前 Abort はすべて DLP_UNAVAILABLE (503)', async () => {
    const p500 = new PresidioDlpProvider({
      analyzerUrl: 'http://analyzer.local',
      anonymizerUrl: 'http://anonymizer.local',
      fetchImpl: async () => new Response('Internal Server Error', { status: 500 }),
    });
    const r500 = await p500.anonymizeText('secret', AbortSignal.timeout(1000));
    assert.equal(r500.ok, false);
    if (!r500.ok) assert.equal(r500.error.code, 'DLP_UNAVAILABLE');

    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const rAbort = await p500.anonymizeText('secret', abortedCtrl.signal);
    assert.equal(rAbort.ok, false);
    if (!rAbort.ok) assert.equal(rAbort.error.reasonTag, 'dlp.presidio.aborted_before_call');

    const pSlow = new PresidioDlpProvider({
      analyzerUrl: 'http://analyzer.local',
      anonymizerUrl: 'http://anonymizer.local',
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('late')), 500);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(init.signal?.reason);
          });
        }),
    });
    const rTimeout = await pSlow.anonymizeText('secret', AbortSignal.timeout(30));
    assert.equal(rTimeout.ok, false);
    if (!rTimeout.ok) assert.equal(rTimeout.error.reasonTag, 'dlp.presidio.analyze_timeout');
  });
});

it('rejects malformed analyzer entries, unchanged anonymization and late responses', async () => {
  const span = { start: 0, end: 3, score: 0.8, entity_type: 'PERSON' };
  for (const item of [null, {}, { ...span, score: 2 }, { ...span, end: 6 }, { ...span, start: -1 }, span]) {
    const provider = new PresidioDlpProvider({
      analyzerUrl: 'http://analyzer.local', anonymizerUrl: 'http://anonymizer.local',
      fetchImpl: async (url) => jsonResponse(String(url).endsWith('/analyze') ? [item] : { text: 'Joe' }),
    });
    const res = await provider.anonymizeText('Joe', AbortSignal.timeout(1000));
    assert.ok(!res.ok && res.error.code === 'DLP_UNAVAILABLE');
  }
  const ctl = new AbortController();
  const late = new PresidioDlpProvider({
    analyzerUrl: 'http://analyzer.local', anonymizerUrl: 'http://anonymizer.local',
    fetchImpl: async () => { ctl.abort(); return jsonResponse([]); },
  });
  assert.equal((await late.anonymizeText('Joe', ctl.signal)).ok, false);
});
