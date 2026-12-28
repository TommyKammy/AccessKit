// D2-03a: the DLP detection evaluation as a test (08 §3; L05; INV-14). The gate runs in `pnpm test`;
// `pnpm run eval:dlp` prints the full report.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createScanner } from '@accesskit-js/dlp';
import { CLASSIFICATIONS, CORPUS, EMAIL, PHONE, SECRET } from './corpus.mjs';
import { covers, evaluate, judge, referenceSetup } from './evaluate.mjs';

const live = () => new AbortController().signal;

test('corpus: unique IDs, the group in the ID, spans that slice the values, no overlap, negatives without values', () => {
  const ids = new Set();
  for (const c of CORPUS) {
    assert.ok(!ids.has(c.id), c.id);
    ids.add(c.id);
    assert.match(c.id, /^[a-z]{2}-[fvn]\d{2}$/);
    assert.equal({ f: 'fixed', v: 'variant', n: 'negative' }[c.id[3]], c.group, c.id);
    assert.ok(c.lang === 'ja' || c.lang === 'en', c.id);
    assert.ok(typeof c.note === 'string' && c.note.length > 0 && !c.note.includes('@'), c.id);
    assert.ok(Object.isFrozen(c) && Object.isFrozen(c.expected), c.id);
    assert.equal(c.expected.length === 0, c.group === 'negative', c.id);
    const spans = [...c.expected].sort((a, b) => a.start - b.start);
    for (const [i, x] of spans.entries()) {
      assert.ok(CLASSIFICATIONS.includes(x.classification), c.id);
      assert.ok(x.start >= 0 && x.end > x.start && x.end <= c.text.length, c.id);
      if (i > 0) assert.ok(spans[i - 1].end <= x.start, `${c.id}: overlapping spans`);
    }
  }
});

test('corpus: every classification has fixed values in both languages, variants and negatives', () => {
  const values = (pred) => CORPUS.flatMap((c) => c.expected.filter((x) => pred(c, x)));
  for (const cl of CLASSIFICATIONS) {
    for (const lang of ['ja', 'en']) assert.ok(values((c, x) => c.group === 'fixed' && c.lang === lang && x.classification === cl).length >= 3, `${cl} ${lang}`);
    assert.ok(values((c, x) => c.group === 'variant' && x.classification === cl).length >= 5, `${cl} variants`);
  }
  const prefix = { [EMAIL]: 'em', [PHONE]: 'ph', [SECRET]: 'sc' };
  for (const cl of CLASSIFICATIONS) assert.ok(CORPUS.filter((c) => c.group === 'negative' && c.id.startsWith(prefix[cl])).length >= 5, `${cl} negatives`);
  assert.ok(CORPUS.filter((c) => c.id.startsWith('gn-')).length >= 5);
});

test('corpus: synthetic only — reserved domains, and no credential Secretlint finds in the source file', async () => {
  for (const c of CORPUS) {
    for (const x of c.expected.filter((y) => y.classification === EMAIL)) {
      const v = c.text.slice(x.start, x.end).normalize('NFKC');
      assert.match(v, /(?:example|\.test|\.invalid|\[192\.0\.2\.\d+\])/i, c.id);
    }
  }
  // Credential-shaped values are joined at run time: the source holds none that the detector finds.
  const { detectors } = referenceSetup();
  const secretlint = detectors.find((d) => d.id === 'secretlint');
  const source = readFileSync(new URL('./corpus.mjs', import.meta.url), 'utf8');
  const r = await secretlint.port.detect(source, { direction: 'output', profileId: 'p' }, live());
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.findings, []);
});

test('judge: union coverage, partial, missed, exact bounds; findings of another classification are false positives', () => {
  const x = { classification: EMAIL, start: 10, end: 20 };
  const f = (classification, start, end) => ({ classification, start, end });
  assert.deepEqual(judge([x], [f(EMAIL, 10, 20)]).spans, [{ classification: EMAIL, outcome: 'covered', exact: true }]);
  assert.deepEqual(judge([x], [f(EMAIL, 5, 25)]).spans, [{ classification: EMAIL, outcome: 'covered', exact: false }]);
  assert.deepEqual(judge([x], [f(EMAIL, 10, 15), f(EMAIL, 15, 20)]).spans, [{ classification: EMAIL, outcome: 'covered', exact: false }]);
  assert.deepEqual(judge([x], [f(EMAIL, 10, 14), f(EMAIL, 15, 20)]).spans, [{ classification: EMAIL, outcome: 'partial', exact: false }]);
  assert.deepEqual(judge([x], [f(PHONE, 10, 20)]), { spans: [{ classification: EMAIL, outcome: 'missed', exact: false }], findings: [{ classification: PHONE, correct: false }] });
  assert.deepEqual(judge([x], [f(EMAIL, 0, 10), f(EMAIL, 20, 30)]).findings, [{ classification: EMAIL, correct: false }, { classification: EMAIL, correct: false }]);
  assert.equal(covers([], 0, 1), false);
  assert.equal(covers([{ start: 0, end: 3 }, { start: 3, end: 6 }], 1, 6), true);
});

test('gate (08 §3): the fixed group has recall 1 for every classification and delivers no value; every detector answers ok', async () => {
  const r = await evaluate(CORPUS, referenceSetup());
  assert.deepEqual(r.failures, []);
  for (const cl of CLASSIFICATIONS) {
    const st = r.byGroup.fixed[cl];
    assert.ok(st.expected > 0, cl);
    assert.equal(st.recall, 1, cl);
    assert.equal(st.partial + st.missed, 0, cl);
  }
  assert.equal(r.scan.fixed.leaked, 0);
  assert.equal(r.scan.fixed.allowed, 0);
  assert.equal(r.scan.fixed.cases, r.cases.fixed);
  // The residual list names only variants, each with its note.
  assert.ok(r.residual.length > 0 && r.residual.every((x) => x.group === 'variant' && x.note.length > 0));
});

test('INV-14: the report holds no text, value or range of the corpus', async () => {
  const r = await evaluate(CORPUS, referenceSetup());
  const json = JSON.stringify(r);
  for (const c of CORPUS) {
    for (const x of c.expected) {
      const v = c.text.slice(x.start, x.end);
      if (v.length >= 6) assert.ok(!json.includes(v), `${c.id}: a value in the report`);
    }
    if (c.text.length >= 12) assert.ok(!json.includes(c.text), `${c.id}: a text in the report`);
  }
  assert.ok(!/"(?:text|start|end|ranges|value)"/.test(json));
});

test('the gate fails on a detector that misses a fixed value (and the value is delivered), and on a detector that does not answer ok', async () => {
  const base = referenceSetup();
  const replace = (id, detect) => {
    const detectors = base.detectors.map((d) => (d.id === id ? Object.freeze({ id: d.id, version: d.version, port: Object.freeze({ detect }) }) : d));
    return { detectors, profile: base.profile, scanner: createScanner(base.profile, detectors) };
  };
  const blind = await evaluate(CORPUS, replace('phone', async () => ({ status: 'ok', findings: [] })));
  assert.ok(blind.failures.some((f) => /^ph-f01: contact\.phone missed in the fixed group$/.test(f)));
  assert.ok(blind.failures.some((f) => /^ph-f01: a contact\.phone value is delivered$/.test(f)));
  assert.ok(blind.scan.fixed.leaked > 0);
  // A value left in a redacted text (the email of the same case is masked) is delivered too.
  assert.ok(blind.failures.some((f) => /^mx-f01: a contact\.phone value is delivered$/.test(f)));
  const failing = await evaluate(CORPUS, replace('secretlint', async () => ({ status: 'error' })));
  assert.ok(failing.failures.some((f) => /^sc-f01: detector secretlint answered error$/.test(f)));
  // A required detector that fails blocks (L01): nothing of a fixed case is delivered by the scan.
  assert.equal(failing.scan.fixed.leaked, 0);
  assert.equal(failing.scan.fixed.blocked, failing.scan.fixed.cases);
});
