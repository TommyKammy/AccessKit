export { ok, err } from './result.js';
export type { Result, SecurityError, SecurityErrorCode } from './result.js';

export { freezeSecurityContext } from './context.js';
export type { AccessChannel, Actor, Principal, SecurityContext } from './context.js';

export { AK_META_KEY, akField, stripAkMeta } from './schema.js';
export type {
  AkFieldMeta,
  CompiledFieldEntry,
  CompiledSchemaIndex,
  SensitivityLevel,
  StructuredMaskStrategy,
  TWithAkMeta,
} from './schema.js';

export { JwtContextFactory, createJwksKeyResolver } from './jwt.js';
export type { AllowedJwsAlg, JwtVerifierConfig } from './jwt.js';

export { defineResourceContract } from './resource.js';
export type {
  ChannelPolicyOverrides,
  CompiledResourceContract,
  ContractReadType,
  ResourceContractDefinition,
} from './resource.js';
