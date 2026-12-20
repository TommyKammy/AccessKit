export type SecurityErrorCode =
  | 'AUTH_UNAVAILABLE'
  | 'AUTH_MISSING_TOKEN'
  | 'AUTH_INVALID_TOKEN'
  | 'AUTH_EXPIRED_TOKEN'
  | 'AUTH_MISSING_TENANT'
  | 'AUTH_INVALID_DELEGATION'
  | 'AUTH_CHANNEL_FORBIDDEN'
  | 'CONTRACT_INVALID_SCHEMA'
  | 'AUTHZ_DENIED'
  | 'RESOURCE_NOT_FOUND'
  | 'DLP_UNAVAILABLE'
  | 'AUDIT_UNAVAILABLE'
  | 'VALIDATION_FAILED'
  | 'CONFLICT_VERSION';

export interface SecurityError {
  readonly code: SecurityErrorCode;
  /** クライアントへ返却可能な安全なメッセージ（機密・内部構造を含めない） */
  readonly publicMessage: string;
  /** HTTP ステータスへの標準マッピング */
  readonly httpStatus: 400 | 401 | 403 | 404 | 409 | 503;
  /** 非機密な診断ラベル（OTel / evidence 用。IDや原文は禁止） */
  readonly reasonTag: string;
}

export type Result<T, E = SecurityError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E = SecurityError>(error: E): Result<never, E> => ({ ok: false, error });
