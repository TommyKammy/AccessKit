import type { StructuredMaskStrategy } from '@accesskit/contract';

export const FIXED_REDACTION_MARKER = '***';

export function applyStructuredMask(
  value: unknown,
  strategy: StructuredMaskStrategy,
): { readonly omit: boolean; readonly value: unknown; readonly masked: boolean } {
  if (strategy === 'none') {
    return { omit: false, value, masked: false };
  }
  if (strategy === 'remove') {
    return { omit: true, value: undefined, masked: true };
  }
  if (value === null || value === undefined) {
    return { omit: false, value: null, masked: false };
  }

  switch (strategy) {
    case 'redact_fixed':
      return { omit: false, value: FIXED_REDACTION_MARKER, masked: true };
    case 'mask_email':
      return {
        omit: false,
        value: typeof value === 'string' ? maskEmail(value) : FIXED_REDACTION_MARKER,
        masked: true,
      };
    case 'mask_phone_last4':
      return {
        omit: false,
        value: typeof value === 'string' ? maskPhoneLast4(value) : FIXED_REDACTION_MARKER,
        masked: true,
      };
  }
}

export function maskEmail(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.indexOf('@');
  if (at <= 1 || at === trimmed.length - 1) return FIXED_REDACTION_MARKER;
  return `${trimmed[0]}***${trimmed.slice(at)}`;
}

export function maskPhoneLast4(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 4) return FIXED_REDACTION_MARKER;
  return `***-****-${digits.slice(-4)}`;
}
