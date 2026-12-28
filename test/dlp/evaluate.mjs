// D2-03a: the evaluation of the fixed detectors on the synthetic corpus (08 §3; L05; INV-14).
//
// Two measurements per case:
//   1. Detection: each fixed detector (email, phone, Secretlint) on the case text. A finding is
//      matched against the expected spans of its classification:
//        - an expected span is `covered` when the findings of its classification that overlap it
//          cover all of it (together), `partial` when they overlap only a part (a redact would leave
//          a part showing), `missed` when none overlaps it; `exact` when one finding has its bounds;
//        - a finding is `correct` when it overlaps an expected span of its classification, otherwise
//          a false positive (a finding of another classification's value counts here too).
//      recall = covered / expected spans; precision = correct / findings (null when there is none).
//   2. Effect: the scanner with the reference host's output profile (ticket-output: email and phone
//      redact, credentials block, every detector required) on the case text. An expected value is
//      `leaked` when the result delivers text (allow or redact) and the redacted ranges do not cover
//      all of the value.
// The gate (08 §3: no miss on the known fixed patterns): in the `fixed` group, no expected span is
// partial or missed and no value is leaked; every detector answers `ok` on every case (L01: a
// failure is never "nothing found"). Variants are measured and listed as residuals; negatives give
// the false positives.
//
// The report holds case IDs, notes (descriptions written in the corpus), classifications and
// numbers, never a text, a value or a range (INV-14).
import { readFileSync } from 'node:fs';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { emailDetector } from '@accesskit-js/dlp-detectors/email';
import { phoneDetector } from '@accesskit-js/dlp-detectors/phone';
import { secretlintDetector } from '@accesskit-js/dlp-secretlint';
import { CLASSIFICATIONS } from './corpus.mjs';

const PROFILE = new URL('../../examples/reference-host/config/ticket-output.dlp.json', import.meta.url);
const CONTEXT = Object.freeze({ direction: 'output', profileId: 'dlp-eval' });

/** The fixed detectors and a scanner with the reference output profile. */
export function referenceSetup() {
  const r = compileDlpProfile(JSON.parse(readFileSync(PROFILE, 'utf8')));
  if (r.status !== 'ok') throw new Error(`ticket-output profile: ${r.code}`);
  const detectors = [emailDetector(), phoneDetector(), secretlintDetector()];
  return { detectors, profile: r.profile, scanner: createScanner(r.profile, detectors) };
}

/** Matches findings against expected spans (see the header). Pure. */
export function judge(expected, findings) {
  const spans = expected.map((x) => {
    const over = findings.filter((f) => f.classification === x.classification && f.start < x.end && x.start < f.end);
    const exact = over.some((f) => f.start === x.start && f.end === x.end);
    if (over.length === 0) return { classification: x.classification, outcome: 'missed', exact };
    return { classification: x.classification, outcome: covers(over, x.start, x.end) ? 'covered' : 'partial', exact };
  });
  const marks = findings.map((f) => ({
    classification: f.classification,
    correct: expected.some((x) => x.classification === f.classification && f.start < x.end && x.start < f.end),
  }));
  return { spans, findings: marks };
}

/** Whether the union of ranges covers [start, end). */
export function covers(ranges, start, end) {
  let at = start;
  for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
    if (r.start > at) break;
    if (r.end > at) at = r.end;
    if (at >= end) return true;
  }
  return at >= end;
}

const emptyStats = () => ({ expected: 0, covered: 0, partial: 0, missed: 0, exact: 0, findings: 0, correct: 0, falsePositives: 0, precision: null, recall: null });
const round = (x) => Math.round(x * 1e4) / 1e4;
const finish = (st) => {
  st.falsePositives = st.findings - st.correct;
  st.precision = st.findings === 0 ? null : round(st.correct / st.findings);
  st.recall = st.expected === 0 ? null : round(st.covered / st.expected);
  return st;
};
const table = () => Object.fromEntries(CLASSIFICATIONS.map((c) => [c, emptyStats()]));

/**
 * Evaluates the corpus. Returns the report (no text, value or range).
 *
 * @param {readonly object[]} corpus
 * @param {{ detectors: object[], scanner: { scan: Function }, profile: { profileId: string, revision: number } }} setup
 */
export async function evaluate(corpus, setup) {
  const signal = new AbortController().signal;
  const all = table();
  const byGroup = { fixed: table(), variant: table(), negative: table() };
  const byLang = { ja: table(), en: table() };
  const scan = Object.fromEntries(['fixed', 'variant', 'negative'].map((g) => [g, { cases: 0, allowed: 0, redacted: 0, blocked: 0, other: 0, values: 0, leaked: 0 }]));
  const residual = [];
  const falsePositives = [];
  const failures = [];

  for (const c of corpus) {
    const findings = [];
    for (const d of setup.detectors) {
      const r = await d.port.detect(c.text, CONTEXT, signal);
      if (r?.status !== 'ok') {
        failures.push(`${c.id}: detector ${d.id} answered ${r?.status}`);
        continue;
      }
      for (const f of r.findings) findings.push({ classification: f.classification, start: f.start, end: f.end });
    }
    const { spans, findings: marks } = judge(c.expected, findings);
    for (const t of [all, byGroup[c.group], byLang[c.lang]]) {
      for (const sp of spans) {
        const st = t[sp.classification];
        st.expected++;
        st[sp.outcome]++;
        if (sp.exact) st.exact++;
      }
      for (const m of marks) {
        const st = t[m.classification] ?? (t[m.classification] = emptyStats());
        st.findings++;
        if (m.correct) st.correct++;
      }
    }
    for (const sp of spans) {
      if (sp.outcome === 'covered') continue;
      residual.push({ id: c.id, group: c.group, classification: sp.classification, outcome: sp.outcome, note: c.note });
      if (c.group === 'fixed') failures.push(`${c.id}: ${sp.classification} ${sp.outcome} in the fixed group`);
    }
    const wrong = {};
    for (const m of marks) if (!m.correct) wrong[m.classification] = (wrong[m.classification] ?? 0) + 1;
    for (const [classification, count] of Object.entries(wrong)) falsePositives.push({ id: c.id, group: c.group, classification, count, note: c.note });

    // 2. The effect through the scanner.
    const res = await setup.scanner.scan(c.text, { signal });
    const sc = scan[c.group];
    sc.cases++;
    if (res.status === 'allow') sc.allowed++;
    else if (res.status === 'redact') sc.redacted++;
    else if (res.status === 'blocked') sc.blocked++;
    else sc.other++;
    if (res.status !== 'allow' && res.status !== 'redact' && res.status !== 'blocked') failures.push(`${c.id}: scan ${res.status}`);
    const ranges = res.status === 'redact' ? res.ranges.map(([start, end]) => ({ start, end })) : [];
    for (const x of c.expected) {
      sc.values++;
      if ((res.status === 'allow' || res.status === 'redact') && !covers(ranges, x.start, x.end)) {
        sc.leaked++;
        if (c.group === 'fixed') failures.push(`${c.id}: a ${x.classification} value is delivered`);
      }
    }
  }

  for (const t of [all, ...Object.values(byGroup), ...Object.values(byLang)]) for (const st of Object.values(t)) finish(st);
  const count = (k, v) => corpus.filter((c) => c[k] === v).length;
  return {
    detectors: setup.detectors.map((d) => `${d.id}@${d.version}`),
    profile: `${setup.profile.profileId}@${setup.profile.revision}`,
    cases: { total: corpus.length, fixed: count('group', 'fixed'), variant: count('group', 'variant'), negative: count('group', 'negative'), ja: count('lang', 'ja'), en: count('lang', 'en') },
    classes: all,
    byGroup,
    byLang,
    scan,
    residual,
    falsePositives,
    failures,
  };
}
