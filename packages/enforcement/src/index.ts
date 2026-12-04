// @accesskit/enforcement public entry (E1, ADR-028).
// E1-01: the protected read and the guarded write, composed in the order of 04 §4; the only thing
// a host delivers is a sealed ProtectedResponse. Generations and cancellation come with E1-02,
// audit evidence and metrics with E1-03.
export type { Awaitable, DecisionReasonCode, EnforcementReasonCode, LoadedResource, Subject } from './common.js';
export { ENFORCEMENT_REASON_CODES } from './common.js';
export type { ReadEnforcement, ReadPlan, ReadReasonCode, ReadStage } from './read.js';
export { enforceRead } from './read.js';
export type { CommitOutcome, ResponseReasonCode, ResponseStage, WriteCommand, WriteEnforcement, WritePlan, WriteReasonCode, WriteStage } from './write.js';
export { enforceWrite } from './write.js';
