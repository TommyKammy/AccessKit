// @accesskit/protector-json public entry.
// D1-01: allow-list projection of flat DTOs and the output schema it conforms to.
// D1-02: protection profiles (remove / fixed-string mask / block) and sealed UTF-8 responses
// (contracts/11 §3 ProtectedResponse).
// D1-03: write DTO validation against the write decision, and the write input schema.
// D2-01b: the read in two steps (draftRead, sealDraft) so that output DLP can redact string fields
// between them (ADR-050).
export type { FieldSource, FlatDto, ProjectionErrorCode, ProjectionResult } from './project.js';
export { PROJECTION_ERROR_CODES, projectRead } from './project.js';
export type { OutputSchema, PropertySchema, WriteSchema } from './schema.js';
export { outputSchemaOf, writeSchemaOf } from './schema.js';
export type {
  CompiledProtection,
  CompileProtectionResult,
  JsonProtectionProfile,
  ProfileErrorDetail,
  ProtectionEffect,
  ProtectionOptions,
} from './profile.js';
export { compileProtectionProfile, MAX_MASK_LENGTH, MAX_OUTPUT_BYTES, PROFILE_ERROR_DETAILS } from './profile.js';
export type { DraftDetection, DraftField, DraftRedaction, DraftResult, ProtectedResponse, ProtectionErrorCode, ProtectionEvidence, ProtectionResult, ReadDraft } from './protect.js';
export { draftRead, MAX_DETECTOR_VERSIONS, PROTECTION_ERROR_CODES, protectedSchemaOf, protectRead, sealDraft } from './protect.js';
export type { WriteErrorCode, WriteTarget, WriteValidationResult } from './write.js';
export { validateWrite, WRITE_ERROR_CODES } from './write.js';
