import type { AccessChannel } from '@accesskit/contract';
import { decodeSealedJsonUtf8 } from '@accesskit/protect';
import { EnforceTelemetry } from './telemetry.js';
import type { EnforceResult, ShadowDiffSummary, ShadowProjectionDiff } from './types.js';

export type ShadowError = 'timeout' | 'evaluation' | 'inspection' | 'recording';
// A write comparison is a decision on the original row, never a second write.
export type ShadowEvaluation = EnforceResult | { readonly decision: 'allow' | 'deny' };

export interface ShadowRunOptions<TLegacy> {
  readonly action: string;
  readonly channel: AccessChannel;
  readonly runLegacy: () => Promise<TLegacy>;
  readonly inspectLegacy: (legacy: TLegacy) => {
    readonly allowed: boolean;
    /** Already disclosed JSON. Compared in memory only, with no keys or values in the summary. */
    readonly projection?: unknown;
    readonly maskKeys?: readonly string[];
    /** Compatibility mode for a single set of top-level fields. */
    readonly topLevelKeys?: readonly string[];
  };
  readonly runShadowAccessKit: (signal: AbortSignal) => Promise<ShadowEvaluation>;
  readonly shadowTimeoutMs?: number;
  readonly awaitShadow?: boolean;
  readonly onDiff?: (summary: ShadowDiffSummary) => void;
  readonly onError?: (kind: ShadowError) => void;
}

export class ShadowModeWrapper {
  private readonly telemetry = new EnforceTelemetry();

  async execute<T>(opts: ShadowRunOptions<T>): Promise<T> {
    // The existing handler remains authoritative even if setup or observation fails.
    const legacy = opts.runLegacy();
    const task = this.observe(opts, legacy);
    const response = await legacy;
    if (opts.awaitShadow) await task;
    return response;
  }

  private async observe<T>(opts: ShadowRunOptions<T>, legacy: Promise<T>): Promise<void> {
    const base = { action: opts.action, channel: opts.channel };
    let stage: ShadowError = 'evaluation';
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const ms = opts.shadowTimeoutMs ?? 150;
      if (!Number.isInteger(ms) || ms <= 0 || ms > 2147483647) throw new Error();
      const controller = new AbortController();
      const start = performance.now();
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          stage = 'timeout';
          reject(new Error());
          controller.abort();
        }, ms);
      });
      const shadow = Promise.resolve().then(() => opts.runShadowAccessKit(controller.signal));
      const result = await Promise.race([shadow, timeout]);
      clearTimeout(timer);
      const akDurationMs = performance.now() - start;
      if (akDurationMs >= ms) {
        stage = 'timeout';
        controller.abort();
        throw new Error();
      }
      const decisionOnly = 'decision' in result;
      if (decisionOnly && result.decision !== 'allow' && result.decision !== 'deny') throw new Error();
      if (!decisionOnly && !result.ok &&
          !['AUTHZ_DENIED', 'RESOURCE_NOT_FOUND'].includes(result.error.code)) throw new Error();
      const akAllowed = decisionOnly ? result.decision === 'allow' : result.ok;
      stage = 'inspection';
      const info = opts.inspectLegacy(await legacy);
      const decisionMatch = info.allowed === akAllowed;
      const legacyOnlyFields: string[] = [];
      const akOnlyFields: string[] = [];
      let projection: ShadowProjectionDiff | undefined;
      if (!decisionMatch) this.telemetry.recordShadowDiff({ ...base, kind: 'decision_mismatch' });
      if (info.allowed && akAllowed && (info.projection !== undefined || info.topLevelKeys)) {
        if (decisionOnly || !result.ok) throw new Error();
        // Read-only key inspection. Never re-encode, return or retain either tree.
        const actual: unknown = JSON.parse(decodeSealedJsonUtf8(result.value.bytes));
        if (!record(actual)) throw new Error();
        if (info.projection !== undefined) {
          if (!record(info.projection)) throw new Error();
          projection = compareKeys(info.projection, actual, new Set(info.maskKeys));
          if (Object.values(projection).some(Boolean)) {
            this.telemetry.recordShadowDiff({ ...base, kind: 'projection_mismatch' });
          }
        } else if (info.topLevelKeys) {
          const expected = new Set(info.topLevelKeys);
          const rows = Array.isArray(actual.items) ? actual.items : [actual];
          const left = new Set<string>(), right = new Set<string>();
          for (const row of rows) {
            if (!record(row)) throw new Error();
            for (const key of expected) if (!Object.hasOwn(row, key)) left.add(key);
            for (const key of Object.keys(row)) if (!expected.has(key)) right.add(key);
          }
          legacyOnlyFields.push(...left);
          akOnlyFields.push(...right);
          if (left.size) this.telemetry.recordShadowDiff({ ...base, kind: 'legacy_field_overexposure', count: left.size });
          if (right.size) this.telemetry.recordShadowDiff({ ...base, kind: 'ak_field_overexposure', count: right.size });
        }
      }
      stage = 'recording';
      const delivery = opts.onDiff?.({ ...base, decisionMatch, legacyAllowed: info.allowed, akAllowed,
        legacyOnlyFields, akOnlyFields, akDurationMs, projection });
      // A collector may return a promise even when typed as a void callback.
      if (delivery !== undefined) {
        await Promise.race([delivery, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error()), ms);
        })]);
      }
    } catch {
      try { this.telemetry.recordShadowDiff({ ...base, kind: 'shadow_error' }); } catch { /* isolated */ }
      try { void Promise.resolve(opts.onError?.(stage)).catch(() => {}); } catch { /* host reconciles absent observations */ }
    } finally {
      clearTimeout(timer);
    }
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Compare by position as well as identity. Only aggregate counts leave this function.
function compareKeys(left: Record<string, unknown>, right: Record<string, unknown>, masks: Set<string>): ShadowProjectionDiff {
  const counts = { rows: 0, order: 0, elements: 0, legacyOnly: 0, akOnly: 0, values: 0, masks: 0, cursor: 0 };
  function visit(a: unknown, b: unknown, page: boolean): void {
    if (Array.isArray(a) && Array.isArray(b)) {
      const keyed = (row: unknown): row is { id: string } => record(row) && typeof row.id === 'string';
      let unmatched = Math.abs(a.length - b.length);
      if (a.every(keyed) && b.every(keyed)) {
        const byId = new Map(b.map((row, i) => [row.id, { row, i }]));
        if (byId.size !== b.length || new Set(a.map((row) => row.id)).size !== a.length) throw new Error();
        unmatched = a.length + b.length;
        for (const [i, row] of a.entries()) {
          const peer = byId.get(row.id);
          if (!peer) continue;
          unmatched -= 2;
          if (i !== peer.i) counts.order++;
          visit(row, peer.row, false);
        }
      } else {
        for (let i = 0; i < Math.min(a.length, b.length); i++) visit(a[i], b[i], false);
      }
      if (page) counts.rows += unmatched;
      else counts.elements += unmatched;
    } else if (record(a) && record(b)) {
      for (const key of Object.keys(a)) {
        if (!Object.hasOwn(b, key)) counts.legacyOnly++;
        else if (key === 'nextCursor' && a[key] !== b[key]) counts.cursor++;
        else if (masks.has(key) && a[key] !== b[key]) counts.masks++;
        else visit(a[key], b[key], key === 'items');
      }
      for (const key of Object.keys(b)) if (!Object.hasOwn(a, key)) counts.akOnly++;
    } else if (a !== b) counts.values++;
  }
  visit(left, right, false);
  return counts;
}
