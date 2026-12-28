// DEL-05. Test-only Case contract. No Ticket route or public SDK entry loads this module.
import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract } from '@accesskit-js/contract';
import { compileProtectionProfile, protectRead } from '@accesskit-js/protector-json';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { emailDetector } from '@accesskit-js/dlp-detectors/email';

const contract = defineResourceContract({
  name: 'Case', version: 'm2', tenantColumn: 'tenant_id', versionColumn: 'revision',
  readSchema: Type.Object({
    title: akField(Type.String(), { sensitivity: 'INTERNAL', freeText: true }),
    contact: Type.Optional(akField(Type.String(), { sensitivity: 'PII', mask: 'mask_email' })),
    memo: Type.Optional(akField(Type.String(), { sensitivity: 'INTERNAL' })),
  }),
  fieldMappings: ['title', 'contact', 'memo'].map(id => ({ id, path: id, column: id })),
});

export const profileVersion = contract.version;

const dlp = compileDlpProfile({
  profileId: 'draftTitle', revision: 1, direction: 'output',
  detectors: [{ id: 'email', version: '1', required: true }],
  classifications: { 'contact.email': 'block' }, mask: '***',
});

// The only two supported projections are fixed at startup. The service allow may be
// broader than the delegated decision. Never pass the host's own field list as an allow.
export function caseProtector(policy, detectors = [emailDetector()]) {
  const scanner = createScanner(dlp.profile, detectors);
  function compile(withContact) {
    const result = compileProtectionProfile(policy, {
      profileId: withContact ? 'caseWithContact' : 'caseTitle', revision: 2,
      resourceType: 'Case', action: 'read',
      rules: contract.readFields
        .filter(id => id !== 'title' && !(withContact && id === 'contact'))
        .map(field => ({ field, effect: 'remove' })),
    }, { structured: { version: contract.version, contract: contract.readProtection } });
    if (result.status !== 'ok') throw new TypeError('Invalid delegated read profile');
    return result.protection;
  }
  const title = compile(false);
  const both = compile(true);

  return async function protect({ request, decision, service }, source, signal, onBlocked) {
    const { fields, protection } = decision;
    const contact = fields.length === 2 && fields[1] === 'contact';
    if (request.issued.versions.protection !== contract.version || decision.semanticsVersion !== 'delegated/1' ||
        decision.outcome !== 'allow' || fields[0] !== 'title' || (!contact && fields.length !== 1) ||
        protection.title !== 'dlp' || (contact && protection.contact !== 'mask_email') ||
        !fields.every(id => service.fields.includes(id))) return undefined;
    const deadline = AbortSignal.timeout(300);
    const stop = AbortSignal.any([signal, deadline]);
    const start = performance.now();
    let findingBlocked = false;
    const result = await protectRead(contact ? both : title, service, source, async (texts, mandatory) => {
      if (!mandatory || texts.length !== 1 || texts[0].field !== 'title') return undefined;
      const scan = await scanner.scan(texts[0].text, { signal: stop });
      findingBlocked = scan.status === 'blocked' && scan.reasonCode === 'BLOCK_FINDING';
      if (scan.status !== 'allow' || stop.aborted) return undefined;
      return { mask: '***', redactions: [], detectorVersions: scan.evidence.detectorVersions,
        findingCount: scan.evidence.findingCount };
    });
    // A policy block and an unavailable detector both withhold the response.
    // Only report the explicit block to the protected journal.
    if (findingBlocked || result.status === 'blocked') onBlocked?.();
    if (result.status !== 'protected' || stop.aborted || performance.now() - start >= 300) return undefined;
    return result.response;
  };
}
