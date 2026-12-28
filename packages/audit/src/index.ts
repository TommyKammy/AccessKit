// @accesskit-js/audit public entry (I1-07, ADR-043): the audit event, its validation, and the sink port.
export type { AuditEvent, AuditScope, AuditDecision, AuditOperation, AuditPolicyRef, AuditEventValidation } from './event.js';
export { validateAuditEvent } from './event.js';
export type { AuditSink, AuditDeliveryResult, AuditRetryReason, AuditRejectReason, AbortSignalLike } from './sink.js';
