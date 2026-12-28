// D2-02c: the reference host's DLP (04 §3, §4; ADR-049, ADR-050, ADR-051, ADR-052, ADR-053).
//
// A resource type may carry two scanners (resources.mjs `dlp`), made here from a DLP profile file and
// the fixed detectors (email, Japanese phone, Secretlint):
//   - `output`: every string field of a read (a single GET, each list row, a receipt's item, an
//     update's response item) after the read profile (enforceRead's and enforceWrite's dlp_output);
//   - `input`: the validated values of an update, before the commit (enforceWrite's dlp_input).
// The Ticket profiles (config/ticket-*.dlp.json):
//   - input: an email address, a phone number or a credential in a written field refuses the update
//     (400). A redact cannot apply to input (ADR-050), and contact data kept out of the writable
//     fields keeps their reads deliverable: a redaction in a writable field withholds the whole read
//     (REDACT_WRITABLE, ADR-050).
//   - output: email addresses and phone numbers are replaced by the mask (internalNote, a field the
//     update cannot write); a credential withholds the whole read.
// Every detector is required: a detector that fails refuses (ADR-049). The scanners count through
// the host's MetricsPort (contracts/11 §3 names), the same port as the enforcement runs.
import { readFileSync } from 'node:fs';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { emailDetector } from '@accesskit-js/dlp-detectors/email';
import { phoneDetector } from '@accesskit-js/dlp-detectors/phone';
import { secretlintDetector } from '@accesskit-js/dlp-secretlint';

/** The fixed detectors the host registers (each call makes new instances). */
export const fixedDetectors = () => [emailDetector(), phoneDetector(), secretlintDetector()];

/** A DLP profile file, compiled (a bad file fails at start, never per request). */
export function loadDlpProfile(path) {
  const r = compileDlpProfile(JSON.parse(readFileSync(path, 'utf8')));
  if (r.status !== 'ok') throw new TypeError(`dlp profile ${path}: ${r.code} at ${r.path}`);
  return r.profile;
}

/**
 * The scanners of a resource type: `{ output?, input? }` from profile files, each of the right
 * direction, with the given detectors and metrics port.
 *
 * @param {{ output?: string, input?: string, metrics?: { increment: Function }, detectors?: object[] }} spec
 */
export function dlpScanners({ output, input, metrics, detectors = fixedDetectors() }) {
  const scannerOf = (path, direction) => {
    if (path === undefined) return undefined;
    const profile = loadDlpProfile(path);
    if (profile.direction !== direction) throw new TypeError(`dlp profile ${path}: not an ${direction} profile`);
    return createScanner(profile, detectors, metrics === undefined ? {} : { metrics });
  };
  return Object.freeze({ output: scannerOf(output, 'output'), input: scannerOf(input, 'input') });
}
