// G1-01b: type check of @accesskit/identity-jose inside the throwaway consumer of
// scripts/package-check.mjs (lib "dom" for jose's declarations, as plan-kysely.ts). Not executed.
import {
  compileTokenProfiles, createKeySet, verifyAccessToken,
  type KeySet, type RejectReason, type TokenProfile, type TokenProfileDefinition, type VerifyResult,
} from '@accesskit/identity-jose';

const definition: TokenProfileDefinition = {
  id: 'idp', issuer: 'https://idp.example.test', audience: ['https://api.example.test'], algorithms: ['RS256'],
  tokenType: { claim: 'token_use', equals: 'access' }, jwks: { url: 'https://idp.example.test/jwks' },
};
const compiled = compileTokenProfiles([definition]);
if (compiled.status === 'ok') {
  const profile: TokenProfile | undefined = compiled.profiles.byIssuer('https://idp.example.test');
  if (profile !== undefined) {
    const made = createKeySet({ keys: [] }, profile);
    const keys = new Map<string, KeySet>(made.status === 'ok' ? [[profile.id, made.keySet]] : []);
    const result: Promise<VerifyResult> = verifyAccessToken('a.b.c', { profiles: compiled.profiles, keys, now: new Date(0) });
    void result.then((r) => {
      if (r.status === 'verified') { const subject: string = r.subject; void subject; }
      if (r.status === 'rejected') { const reason: RejectReason = r.reason; void reason; }
    });
    // @ts-expect-error the time is required
    void verifyAccessToken('a.b.c', { profiles: compiled.profiles, keys });
  }
}
// @ts-expect-error HS256 is not an access token algorithm
const hs: TokenProfileDefinition = { ...definition, algorithms: ['HS256'] };
void hs;
