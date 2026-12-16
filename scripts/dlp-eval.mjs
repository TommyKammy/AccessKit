// D2-03a: the DLP detection evaluation (08 §3; L05). Run through `pnpm run eval:dlp`, which first
// builds the packages (tsc -b).
//
// Runs the fixed detectors and the reference output profile on the synthetic corpus
// (test/dlp/corpus.mjs) and prints the report (test/dlp/evaluate.mjs): per classification, group
// and language, the expected values, covered / partial / missed, exact bounds, findings, false
// positives, precision and recall; the effect through the scanner; the residual misses and the
// false positives by case ID. The report holds no text, value or range (INV-14).
//
// Usage: node scripts/dlp-eval.mjs [--json <file>]   (exit 1 when the gate fails: a miss or a
// delivered value in the fixed group, or a detector that does not answer ok)
import { writeFileSync } from 'node:fs';
import { arch, platform } from 'node:os';
import { CORPUS } from '../test/dlp/corpus.mjs';
import { evaluate, referenceSetup } from '../test/dlp/evaluate.mjs';

const args = process.argv.slice(2);
const report = { node: process.version, platform: platform(), arch: arch(), ...(await evaluate(CORPUS, referenceSetup())) };
const out = `${JSON.stringify(report, null, 2)}\n`;
process.stdout.write(out);
if (args.includes('--json')) writeFileSync(args[args.indexOf('--json') + 1], out);
if (report.failures.length > 0) {
  console.error(`dlp-eval: FAIL\n- ${report.failures.join('\n- ')}`);
  process.exit(1);
}
console.error('dlp-eval: ok');
