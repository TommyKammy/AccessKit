export { JsonProtector } from './protector.js';
export type { ListItemWithDirective } from './protector.js';

export { PresidioDlpProvider } from './presidio.js';
export type { PresidioConfig } from './presidio.js';

export {
  FIXED_REDACTION_MARKER,
  applyStructuredMask,
  maskEmail,
  maskPhoneLast4,
} from './masks.js';

export { decodeSealedJsonUtf8 } from './types.js';
export type {
  ArrayItemFilter,
  DlpAnonymizeResult,
  DlpProvider,
  ProtectOptions,
  ProtectedOutput,
  ProtectionEvidence,
  SealedJsonBytes,
} from './types.js';
