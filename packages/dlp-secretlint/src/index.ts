// The Secretlint adapter (D2-02b; 04 §3 "秘密情報（Secretlintの選択rules）"; 02 "coreと選択rulesだけ。
// CLI/ファイル走査依存、出力漏えい、time budget、Node境界を調査"; ADR-008, ADR-052).
//
// The text is linted in process by `lintSource` of @secretlint/core (pinned), with a fixed list of
// its built-in rules: the recommended rules without `filter-comments`. That rule drops findings that
// the text itself marks with `secretlint-disable` comments, so text under scan could switch its own
// check off; no other rule reads such directives. No file, CLI, config file or rule package is
// loaded. What is linted is the text and a copy of it in which every letter that is not an ASCII
// letter is a space (port.ts `lintCopyOf`, D2-02d): the rules' guard against a token glued to a word
// would otherwise miss every token written directly after a Japanese letter. The copy has the same
// length, so its ranges are the text's. The copy alone broke a token with such a letter inside it (a
// connection string's password in kana); the text is linted too and the ranges are united (RV-03,
// DOC-17 R-03). A text without such letters is its own copy and is linted once.
//
// Only each message's rule ID and range leave the adapter. Messages and their data (the secret, a
// translated description) are never read past the rule ID, and `maskSecrets` keeps them masked
// inside the library too. Secretlint's ranges are UTF-16 indexes into the linted string (measured
// in D2-02b): every range is checked against the text (`isRangeOf`), and a range that is not one,
// a rule ID outside the list or a library throw is an `error` of this detector (04 §3: a mismatch
// is an error; a required detector's error blocks: ADR-049).
//
// Each lint is synchronous work behind one promise: the host's signal is checked before, between and
// after them, and a deadline that passes during one is the scanner's to enforce (ADR-049). Measured
// in D2-02b on 64 KiB inputs, and again in RV-03 for the two lints.
import type { RegisteredDetector } from '@accesskit-js/dlp';
import { lintSource } from '@secretlint/core';
import { getBuiltinRule } from '@secretlint/core/builtin';
import { SECRETLINT_DETECTOR_ID, portOf } from './port.js';

export { SECRETLINT_CLASSIFICATION, SECRETLINT_DETECTOR_ID } from './port.js';
/**
 * The adapter's own revision and the library's version: findings carry it, profiles pin it.
 * Revision 2 (D2-02d): the lint copy (non-ASCII letters as spaces).
 * Revision 3 (RV-03, DOC-17 R-03): the text and the copy, the union of their ranges.
 */
export const SECRETLINT_DETECTOR_VERSION = '3+secretlint.14.1.0';

/**
 * The rules the adapter runs, as Secretlint's rule IDs: the recommended rules of @secretlint/core
 * 14.1.0, in its order, without `filter-comments`. A change of this list is a change of the version.
 */
export const SECRETLINT_RULE_IDS: readonly string[] = Object.freeze([
  'aws', 'gcp', 'privatekey', 'npm', 'basicauth', 'slack', 'sendgrid', 'shopify', 'stripe', 'github', 'gitlab', 'grafana', 'openai',
  'anthropic', 'groq', 'huggingface', 'linear', 'notion', '1password', 'database-connection-string', 'hashicorp-vault', 'vercel',
  'databricks', 'docker', 'figma', 'cloudflare', 'tailscale',
].map((name) => `@secretlint/secretlint-rule-${name}`));

/** The name the text is linted under: no file is read (`noPhysicFilePath`); rules see a plain text. */
const SOURCE_PATH = 'accesskit-dlp.txt';

type Config = Parameters<typeof lintSource>[0]['options']['config'];

/** The lint config of the fixed rules, or a thrown Error if the installed library lacks one of them. */
function configOf(): Config {
  const rules = SECRETLINT_RULE_IDS.map((id) => {
    const rule = getBuiltinRule(id);
    if (rule === undefined || rule.meta.id !== id || 'rules' in rule) throw new Error(`secretlint: rule ${id} is not a built-in rule`);
    return { id, rule };
  });
  return { rules } as Config;
}

/** The Secretlint detector, to register with a scanner (createScanner) under its fixed ID and version. */
export function secretlintDetector(): RegisteredDetector {
  const config = configOf();
  const lint = (text: string): Promise<unknown> => lintSource({
    source: { content: text, filePath: SOURCE_PATH, contentType: 'text' },
    options: { config, locale: 'en', maskSecrets: true, noPhysicFilePath: true },
  });
  return Object.freeze({ id: SECRETLINT_DETECTOR_ID, version: SECRETLINT_DETECTOR_VERSION, port: portOf(lint, SECRETLINT_RULE_IDS, SECRETLINT_DETECTOR_VERSION) });
}
