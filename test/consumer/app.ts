// Type check run inside the throwaway consumer of scripts/package-check.mjs (Q03): the published
// .d.ts files, resolved from the installed tarballs with the consumer's own strict settings.
// Not executed; `tsc --noEmit` must pass with zero errors (the @ts-expect-error lines included).
import {
  authorize,
  compilePolicy,
  REASON_CODES,
  type AuthorizationDecision,
  type AuthorizationRequest,
  type CatalogDefinition,
  type CompiledPolicy,
  type PolicyDefinition,
  type ReasonCode,
  type RuleMatchProvider,
} from '@accesskit/core';
import { createCaslProvider, PROVIDER_VERSION } from '@accesskit/provider-casl';
import {
  compileProtectionProfile,
  outputSchemaOf,
  projectRead,
  protectRead,
  type CompiledProtection,
  type FieldSource,
  type FlatDto,
  type ProjectionResult,
  type ProtectedResponse,
  type ProtectionErrorCode,
} from '@accesskit/protector-json';
import { describeAction, type ActionDescription } from '@accesskit/core';

declare const policy: PolicyDefinition;
declare const catalog: CatalogDefinition;
declare const request: AuthorizationRequest;

const provider: RuleMatchProvider = createCaslProvider();
const version: string = PROVIDER_VERSION;

const result = compilePolicy(
  policy,
  { id: 'p', revision: 1, digest: 'sha256:x', semanticsVersion: 'strict/1' },
  catalog,
  { id: 'c', revision: 1, digest: 'sha256:y' },
  provider,
);

export function fieldsOf(compiled: CompiledPolicy): readonly string[] {
  const d: AuthorizationDecision = authorize(compiled, request);
  if (d.outcome === 'allow') return d.fields;
  const reason: ReasonCode = d.reasonCode;
  // @ts-expect-error fields exist only on an allow
  void d.fields;
  return REASON_CODES.includes(reason) ? [] : [version];
}

if (result.status === 'ok') fieldsOf(result.compiled);

// @ts-expect-error a failed compile has no compiled policy
else void result.compiled;

declare const source: FieldSource;
export function dtoOf(compiled: CompiledPolicy): FlatDto | undefined {
  const d = authorize(compiled, request);
  if (d.outcome !== 'allow') return undefined;
  const p: ProjectionResult = projectRead(compiled, d, source);
  if (p.status === 'ok') return p.dto;
  // @ts-expect-error a failed projection has no dto
  void p.dto;
  const desc: ActionDescription | undefined = describeAction(compiled, 'Ticket', 'read');
  return desc === undefined || outputSchemaOf(compiled, 'Ticket', 'read') === undefined ? undefined : {};
}
// @ts-expect-error the dto is read-only
export const frozen = (dto: FlatDto): void => { dto.title = 'x'; };

export function bytesOf(compiled: CompiledPolicy): Uint8Array | ProtectionErrorCode | undefined {
  const c = compileProtectionProfile(compiled, { profileId: 'p', revision: 1, resourceType: 'Ticket', action: 'read', rules: [{ field: 'internalNote', effect: 'remove' }] });
  if (c.status !== 'ok') return undefined;
  const protection: CompiledProtection = c.protection;
  const d = authorize(compiled, request);
  if (d.outcome !== 'allow') return undefined;
  const r = protectRead(protection, d, source);
  if (r.status !== 'protected') return r.reasonCode;
  const response: ProtectedResponse = r.response;
  return response.copyBytes();
}
// @ts-expect-error effects are a closed set
compileProtectionProfile({} as CompiledPolicy, { profileId: 'p', revision: 1, resourceType: 'T', action: 'read', rules: [{ field: 'f', effect: 'hide' }] });

// @ts-expect-error the internal modules are not exported
import('@accesskit/core/dist/authorize.js');
// @ts-expect-error the internal modules are not exported
import('@accesskit/provider-casl/dist/provider.js');
// @ts-expect-error the internal modules are not exported
import('@accesskit/protector-json/dist/project.js');

// @ts-expect-error semanticsVersion is a literal
compilePolicy(policy, { id: 'p', revision: 1, digest: 'd', semanticsVersion: 'strict/2' }, catalog, { id: 'c', revision: 1, digest: 'd' }, provider);
