// Type-level test (tsc --noEmit): the protection types of @accesskit-js/protector-json are those of
// contracts/11 §3 (extracted verbatim into contract-11-s3.generated.ts), except for the delta of
// ADR-026: ProtectionResult narrows `reasonCode: string` to the closed PROTECTION_ERROR_CODES and
// makes its members read-only, so every result is still a contract ProtectionResult.
import type * as P from '../src/index.js';
import type * as C from './contract-11-s3.generated.js';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

/** ADR-026 as written in the ADR (docs/adr/ADR-026-fixed-mask-and-sealed-response.md). */
type Adr026ProtectionResult =
  | { readonly status: 'protected'; readonly response: C.ProtectedResponse }
  | { readonly status: 'blocked' | 'error'; readonly reasonCode: P.ProtectionErrorCode };

export type Checks = [
  Assert<Equal<P.ProtectedResponse, C.ProtectedResponse>>,
  Assert<Equal<P.ProtectionEvidence, C.ProtectionEvidence>>,
  Assert<Equal<P.ProtectionResult, Adr026ProtectionResult>>,
  Assert<P.ProtectionResult extends C.ProtectionResult ? true : false>,
  Assert<Equal<P.ProtectionErrorCode, (typeof import('../src/index.js'))['PROTECTION_ERROR_CODES'][number]>>,
];

// Sanity check that Equal can fail (keeps the test honest).
// @ts-expect-error - the contract's reasonCode is any string.
export type MustFail = Assert<Equal<P.ProtectionResult, C.ProtectionResult>>;
