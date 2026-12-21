import type { Result } from '@accesskit/contract';
import type { ProtectionDirective } from '@accesskit/authz-casl';

declare const SEALED_JSON_BRAND: unique symbol;

export type SealedJsonBytes = Uint8Array & {
  readonly [SEALED_JSON_BRAND]: 'accesskit-sealed-json-bytes';
};

export function sealJsonBytes(raw: Uint8Array): SealedJsonBytes {
  return raw as SealedJsonBytes;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
export function decodeSealedJsonUtf8(sealed: SealedJsonBytes): string {
  return utf8Decoder.decode(sealed);
}

export type ArrayItemFilter = (
  item: Record<string, unknown>,
  directive: ProtectionDirective,
) => boolean;

export interface ProtectionEvidence {
  readonly accessedFields: readonly string[];
  readonly redactedFields: readonly string[];
  readonly dlpApplied: boolean;
  readonly dlpCalls: number;
  readonly dlpEntitiesDetected: number;
  readonly itemCount: number;
  readonly byteLength: number;
}

export interface ProtectedOutput {
  readonly bytes: SealedJsonBytes;
  readonly contentType: 'application/json; charset=utf-8';
  readonly evidence: ProtectionEvidence;
}

export interface DlpAnonymizeResult {
  readonly anonymizedText: string;
  readonly entitiesDetected: number;
}

export interface DlpProvider {
  anonymizeText(
    text: string,
    signal: AbortSignal,
  ): Promise<Result<DlpAnonymizeResult>>;
}

export interface ProtectOptions {
  readonly signal?: AbortSignal;
  readonly arrayItemFilters?: Readonly<Record<string, ArrayItemFilter>>;
  readonly dlpTimeoutMs?: number;
  readonly dlpMaxConcurrency?: number;
}
