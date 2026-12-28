// validateWrite (D1-03; 03 §4 更新 "更新可能なfieldをallow-listで確認し、不明キーは無視せず要求全体を拒否";
// 04 §2 "write DTOは別Schemaと許可fieldで検査する"; ADR-027; INV-08; S07, S08).
// Checks a client's write input (a partial update of one resource) against the write decision the
// host got for it, and returns a new flat object of the changes. Nothing of the input object is
// reused: the result holds only primitives copied from own data properties, in a fresh frozen object.
//
// Checks, in order (the first that applies decides; nothing is ever thrown). Within a class the
// result does not depend on the order of the input's keys.
//   1 the decision is an allow                                       NOT_ALLOWED
//   2 the decision belongs to this compiled policy, its action is a registered write, its fields
//     are the action's fields                                        BINDING_MISMATCH
//   3 the target is a plain record {type, id, tenantId, version, action} of strings
//                                                                    INVALID_TARGET
//   4 the target is what the decision was made for: the same resource version and the same
//     action (a read allow, or an allow of another write action, never stands for this one)
//                                                                    BINDING_MISMATCH
//   5 the input is a plain record of own data properties, not empty, with at most as many keys as
//     the type has fields                                            INVALID_INPUT
//   6 every key is a field of the resource type                      UNKNOWN_FIELD
//   7 every key is a field the decision allows to write (never a hard-prohibited one, never a
//     field only another action or only a read discloses)            FIELD_NOT_ALLOWED
//   8 every value has the field's catalog type: a well-formed string, a safe integer, a boolean;
//     no null, no conversion                                         INVALID_VALUE
// The decision is made on the snapshot before the change. The host still checks the business rules
// of the result, and re-checks epoch, version and permission in the same transaction (03 §4 更新).
import type { AttributeType, AuthorizationDecision, CompiledPolicy } from '@accesskit-js/core';
import { bindDecision } from './binding.js';
import type { FlatDto } from './project.js';
import { scalarOf } from './project.js';
import { dataRecord } from './record.js';

/** The write the host is about to perform: the resource version it authorized and the action. */
export interface WriteTarget {
  type: string;
  id: string;
  tenantId: string;
  version: string;
  action: string;
}

export const WRITE_ERROR_CODES: readonly [
  'NOT_ALLOWED', 'BINDING_MISMATCH', 'INVALID_TARGET', 'INVALID_INPUT', 'UNKNOWN_FIELD', 'FIELD_NOT_ALLOWED', 'INVALID_VALUE',
] = Object.freeze([
  'NOT_ALLOWED', 'BINDING_MISMATCH', 'INVALID_TARGET', 'INVALID_INPUT', 'UNKNOWN_FIELD', 'FIELD_NOT_ALLOWED', 'INVALID_VALUE',
] as const);
export type WriteErrorCode = (typeof WRITE_ERROR_CODES)[number];

export type WriteValidationResult =
  | { readonly status: 'ok'; readonly changes: FlatDto }
  | { readonly status: 'error'; readonly reasonCode: WriteErrorCode };

const TARGET_KEYS = ['type', 'id', 'tenantId', 'version', 'action'] as const;

const fail = (reasonCode: WriteErrorCode): WriteValidationResult => Object.freeze({ status: 'error', reasonCode });

/**
 * Validates `input` (the client's changes, parsed JSON or a plain object the host built) against
 * `decision`, the allow that `authorize(compiled, …)` returned for `target`. On success `changes`
 * holds exactly the input's fields, in the action's field order.
 */
export function validateWrite(compiled: CompiledPolicy, decision: AuthorizationDecision, target: WriteTarget, input: unknown): WriteValidationResult {
  try {
    return validate(compiled, decision, target, input);
  } catch {
    // Only host-supplied objects can throw here (a Proxy trap, a revoked Proxy).
    return fail('INVALID_INPUT');
  }
}

function validate(compiled: CompiledPolicy, decision: AuthorizationDecision, target: WriteTarget, input: unknown): WriteValidationResult {
  // 1-2. An allow of this compiled policy for a registered write action.
  const bound = bindDecision(compiled, decision, 'write');
  if (typeof bound === 'string') return fail(bound);
  const { evidence: ev, desc, allowed } = bound;

  // 3-4. The target, and that it is what the decision was made for.
  const t = dataRecord(target, TARGET_KEYS.length);
  if (t === undefined || TARGET_KEYS.some((k) => typeof t.get(k) !== 'string')) return fail('INVALID_TARGET');
  if (
    t.get('type') !== ev.resourceType ||
    t.get('id') !== ev.resourceId ||
    t.get('tenantId') !== ev.tenantId ||
    t.get('version') !== ev.resourceVersion ||
    t.get('action') !== ev.action
  ) {
    return fail('BINDING_MISMATCH');
  }

  // 5. The input: own enumerable data properties of a plain record, accessors never called.
  const types = new Map<string, AttributeType>(desc.typeFields.map((f) => [f.name, f.type]));
  const values = dataRecord(input, types.size);
  if (values === undefined || values.size === 0) return fail('INVALID_INPUT');

  // 6-7. Every key, as a class: unknown keys first, then keys the decision does not allow.
  for (const key of values.keys()) if (!types.has(key)) return fail('UNKNOWN_FIELD');
  for (const key of values.keys()) if (!allowed.has(key)) return fail('FIELD_NOT_ALLOWED');

  // 8. A new tree in the action's field order, each value of its catalog type.
  const changes: Record<string, string | number | boolean> = Object.create(null);
  for (const name of desc.actionFields) {
    if (!values.has(name)) continue;
    const v = scalarOf(values.get(name), types.get(name) as AttributeType);
    if (v === undefined) return fail('INVALID_VALUE');
    changes[name] = v;
  }
  return Object.freeze({ status: 'ok', changes: Object.freeze(changes) });
}
