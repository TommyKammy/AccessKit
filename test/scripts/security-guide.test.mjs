import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import input from '../../examples/reference-host/config/ticket-input.dlp.json' with { type: 'json' };
import output from '../../examples/reference-host/config/ticket-output.dlp.json' with { type: 'json' };
import { EMAIL_CLASSIFICATION, EMAIL_DETECTOR_ID } from '../../packages/dlp-detectors/dist/email.js';
import { PHONE_CLASSIFICATION, PHONE_DETECTOR_ID } from '../../packages/dlp-detectors/dist/phone.js';
import { SECRETLINT_CLASSIFICATION, SECRETLINT_DETECTOR_ID } from '../../packages/dlp-secretlint/dist/index.js';

test('REL-05: the documented mandatory detectors and actions match both Ticket profiles', () => {
  const guide = readFileSync(new URL('../../docs/security-guide.md', import.meta.url), 'utf8');
  const classes = new Map([
    [EMAIL_DETECTOR_ID, EMAIL_CLASSIFICATION],
    [PHONE_DETECTOR_ID, PHONE_CLASSIFICATION],
    [SECRETLINT_DETECTOR_ID, SECRETLINT_CLASSIFICATION],
  ]);
  const rows = [...guide.matchAll(/^\| `(\w+)` \| `([\w.]+)` \| `(block|redact)` \| `(block|redact)` \|/gm)];
  for (const [, id, classification] of rows) assert.equal(classification, classes.get(id));
  for (const [profile, column] of [[input, 3], [output, 4]]) {
    assert.deepEqual(rows.map(row => row[1]).sort(), profile.detectors.map(d => d.id).sort());
    for (const detector of profile.detectors) assert.equal(detector.required, true, detector.id);
    assert.deepEqual(Object.fromEntries(rows.map(row => [row[2], row[column]])), profile.classifications);
  }
});
