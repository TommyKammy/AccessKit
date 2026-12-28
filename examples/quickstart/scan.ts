import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { emailDetector } from '@accesskit-js/dlp-detectors/email';

const email = emailDetector();
const config = compileDlpProfile({
  profileId: 'contact-output', revision: 1, direction: 'output',
  detectors: [{ id: email.id, version: email.version, required: true }],
  classifications: { 'contact.email': 'redact' },
  mask: '[MASK]',
});
if (config.status !== 'ok') throw new Error('INVALID_PROFILE');

const scanner = createScanner(config.profile, [email]);
const result = await scanner.scan('Contact alex@example.test', {
  signal: AbortSignal.timeout(2000),
});
if (result.status !== 'redact') throw new Error('EXPECTED_REDACTION');
console.log(result.text);
