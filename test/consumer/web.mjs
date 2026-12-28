// ADR-067. The exact same synthetic inputs are consumed by Node and workerd.
// Keep assertion diagnostics independent of credentials and resource values.
import { compilePolicy, authorize } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { emailDetector, findEmails } from '@accesskit-js/dlp-detectors/email';
import { phoneDetector, findPhones } from '@accesskit-js/dlp-detectors/phone';
import { validateAuditEvent } from '@accesskit-js/audit';
import { compileTokenProfiles } from '@accesskit-js/identity-jose';
import { createJwksVerifier } from '@accesskit-js/identity-jose/jwks';
import { createBearerAuthenticator, createGateway } from '@accesskit-js/gateway';
import { readRoute } from '@accesskit-js/gateway/facade';
import policy from './policy.example.json' with { type: 'json' };
import catalog from './catalog.example.json' with { type: 'json' };
import fixtures from './authorization-cases.json' with { type: 'json' };
import identity from './synthetic.json' with { type: 'json' };

function check(ok, label) {
  if (!ok) throw new Error(label);
}

function authentication(principal) {
  const { issuer, audience, jwk, now } = identity;
  const url = issuer + '/jwks';
  const profiles = compileTokenProfiles([{ id: 'web', issuer, audience: [audience], algorithms: ['ES256'],
    tokenType: { typ: 'at+jwt' }, jwks: { url } }]);
  check(profiles.status === 'ok', 'token profile');
  const verifier = createJwksVerifier({
    profiles: profiles.profiles,
    fetch: async () => Response.json({ keys: [jwk] }),
  });
  return createBearerAuthenticator({
    verify: (token, date, signal) => verifier.verify(token, date, signal),
    now: () => new Date(now),
    resolve: async subject => subject.subject === principal.id ? { status: 'authenticated', principal } : { status: 'rejected' },
  });
}

async function test() {
  const ref = ({ id, revision }) => ({ id, revision, digest: 'sha256:fixture-' + id });
  const result = compilePolicy(policy, { ...ref(policy), semanticsVersion: 'strict/1' },
    catalog, ref(catalog), createCaslProvider());
  check(result.status === 'ok', 'compile');
  const { compiled } = result;
  check(fixtures.cases.length === 32, 'fixtures');
  for (const { principal, resource, action, expectedAccessEpoch, expected, id } of fixtures.cases) {
    check(authorize(compiled, { principal, resource, action, expectedAccessEpoch }).outcome === expected.outcome, id);
  }
  const { principal, resource, expectedAccessEpoch } = fixtures.cases.find(c => c.id === 'F01');
  const profile = compileProtectionProfile(compiled, {
    profileId: 'web', revision: 1, resourceType: 'Ticket', action: 'read',
    mask: '***', rules: [{ field: 'internalNote', effect: 'mask' }],
  });
  const text = '📨 a@example.test or +1 202-555-0147';
  check(JSON.stringify(findEmails(text)) === '[[3,17]]', 'email offsets');
  check(JSON.stringify(findPhones(text)) === '[[21,36]]', 'phone offsets');
  const detectors = [emailDetector(), phoneDetector()];
  const scan = compileDlpProfile({
    profileId: 'web', revision: 1, direction: 'output', mask: '***',
    detectors: detectors.map(({ id, version }) => ({ id, version, required: true })),
    classifications: { 'contact.email': 'redact', 'contact.phone': 'redact' },
  });
  check(profile.status === 'ok' && scan.status === 'ok', 'profiles');
  const dlp = createScanner(scan.profile, detectors);
  const redacted = await dlp.scan(text, { signal: new AbortController().signal });
  check(redacted.status === 'redact' && redacted.text === '📨 *** or ***', 'redaction');
  const down = createScanner(scan.profile, [{ ...detectors[0], port: {
    detect: async () => ({ status: 'error', code: 'unavailable' }),
  } }, detectors[1]]);
  const failed = await down.scan(text, { signal: new AbortController().signal });
  check(failed.status === 'blocked' && failed.reasonCode === 'DETECTOR_FAILED' && !('text' in failed), 'required detector');

  const event = identity.event;
  check(validateAuditEvent(event).status === 'ok', 'audit validation');
  check(validateAuditEvent({ ...event, body: text }).status === 'invalid', 'audit extras');

  let mode = 'read';
  let loads = 0;
  let auditAttempts = 0;
  const gateway = createGateway({
    authenticate: authentication(principal),
    monotonicNow: () => performance.now(),
    routes: [readRoute({
      path: '/v1/tickets/:id',
      prepare: ({ id, principal: authenticated }) => id !== resource.id ? undefined : {
        compiled, principal: authenticated, expectedAccessEpoch, protection: profile.protection, dlp,
        load() {
          loads++;
          return { resource, values: { id, title: 'Example', status: 'open', internalNote: 'hidden' } };
        },
        finalCheck: c => mode === 'read' && c.accessEpoch === expectedAccessEpoch && c.resourceVersion === resource.version,
        recordRefusal() {
          auditAttempts++;
          if (mode === 'audit-down') throw new Error('unavailable');
        },
      },
    })],
  });
  const get = (token, signal) => gateway.fetch(new Request('https://example.invalid/v1/tickets/' + resource.id,
    { headers: { authorization: 'Bearer ' + token }, signal }));
  check((await get(identity.expired)).status === 401 && loads === 0, 'expired');
  const abort = new AbortController();
  abort.abort();
  check((await get(identity.valid, abort.signal)).status === 503 && loads === 0, 'cancelled');
  const response = await get(identity.valid);
  check(response.status === 200 && response.headers.get('cache-control') === 'no-store', 'delivery');
  check(response.headers.get('etag') === '"' + resource.version + '"', 'version');
  check(await response.text() === '{"id":"ticket-1","title":"Example","status":"open"}', 'sealed projection');
  mode = 'revoked';
  const denied = await get(identity.valid);
  check(denied.status === 404 && auditAttempts === 1 && !(await denied.text()).includes('Example'), 'revocation');
  mode = 'audit-down';
  const outage = await get(identity.valid);
  check(outage.status === 503 && auditAttempts === 2 && !(await outage.text()).includes('Example'), 'audit failure');
}

export default { test };
