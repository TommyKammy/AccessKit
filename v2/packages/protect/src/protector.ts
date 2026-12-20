import type { TObject, TSchema } from '@sinclair/typebox';
import { err, ok, type Result } from '@accesskit/contract';
import type { AnyContract, ProtectionDirective } from '@accesskit/authz-casl';
import { applyStructuredMask } from './masks.js';
import {
  sealJsonBytes,
  type ArrayItemFilter,
  type DlpProvider,
  type ProtectedOutput,
  type ProtectOptions,
} from './types.js';

const utf8Encoder = new TextEncoder();

interface DlpSlot {
  readonly target: Record<string, unknown>;
  readonly key: string;
  readonly path: string;
  readonly rawText: string;
}

interface ProjectionAccumulator {
  readonly accessedFields: Set<string>;
  readonly redactedFields: Set<string>;
  readonly dlpSlots: DlpSlot[];
}

export interface ListItemWithDirective {
  readonly record: Record<string, unknown>;
  readonly directive: ProtectionDirective;
}

export class JsonProtector {
  constructor(private readonly dlpProvider?: DlpProvider) {}

  async protectRead(
    contract: AnyContract,
    record: Record<string, unknown>,
    directive: ProtectionDirective,
    options: ProtectOptions = {},
  ): Promise<Result<ProtectedOutput>> {
    const acc: ProjectionAccumulator = {
      accessedFields: new Set(),
      redactedFields: new Set(),
      dlpSlots: [],
    };

    const projected = projectRootRecord(
      contract,
      record,
      directive,
      options.arrayItemFilters,
      acc,
    );

    const dlpRes = await this.executeDlpSlots(acc, options);
    if (!dlpRes.ok) return dlpRes;

    const bytes = sealJsonBytes(utf8Encoder.encode(JSON.stringify(projected)));

    return ok({
      bytes,
      contentType: 'application/json; charset=utf-8',
      evidence: Object.freeze({
        accessedFields: Object.freeze([...acc.accessedFields]),
        redactedFields: Object.freeze([...acc.redactedFields]),
        dlpApplied: dlpRes.value.dlpApplied,
        dlpCalls: dlpRes.value.dlpCalls,
        dlpEntitiesDetected: dlpRes.value.dlpEntitiesDetected,
        itemCount: 1,
        byteLength: bytes.byteLength,
      }),
    });
  }

  async protectList(
    contract: AnyContract,
    entries: readonly ListItemWithDirective[],
    nextCursor: string | null,
    maxItemsPerCall: number,
    options: ProtectOptions = {},
  ): Promise<Result<ProtectedOutput>> {
    if (entries.length > maxItemsPerCall) {
      return err({
        code: 'AUTHZ_DENIED',
        publicMessage: 'Result set exceeds allowed channel limit.',
        httpStatus: 403,
        reasonTag: 'protect.list.blast_radius_exceeded',
      });
    }

    const acc: ProjectionAccumulator = {
      accessedFields: new Set(),
      redactedFields: new Set(),
      dlpSlots: [],
    };

    const items: Record<string, unknown>[] = [];
    for (const entry of entries) {
      items.push(
        projectRootRecord(
          contract,
          entry.record,
          entry.directive,
          options.arrayItemFilters,
          acc,
        ),
      );
    }

    const dlpRes = await this.executeDlpSlots(acc, options);
    if (!dlpRes.ok) return dlpRes;

    const envelope = { items, nextCursor };
    const bytes = sealJsonBytes(utf8Encoder.encode(JSON.stringify(envelope)));

    return ok({
      bytes,
      contentType: 'application/json; charset=utf-8',
      evidence: Object.freeze({
        accessedFields: Object.freeze([...acc.accessedFields]),
        redactedFields: Object.freeze([...acc.redactedFields]),
        dlpApplied: dlpRes.value.dlpApplied,
        dlpCalls: dlpRes.value.dlpCalls,
        dlpEntitiesDetected: dlpRes.value.dlpEntitiesDetected,
        itemCount: items.length,
        byteLength: bytes.byteLength,
      }),
    });
  }

  private async executeDlpSlots(
    acc: ProjectionAccumulator,
    options: ProtectOptions,
  ): Promise<
    Result<{
      readonly dlpApplied: boolean;
      readonly dlpCalls: number;
      readonly dlpEntitiesDetected: number;
    }>
  > {
    if (acc.dlpSlots.length === 0) {
      return ok({ dlpApplied: false, dlpCalls: 0, dlpEntitiesDetected: 0 });
    }

    if (!this.dlpProvider) {
      return err({
        code: 'DLP_UNAVAILABLE',
        publicMessage: 'Data protection service is not configured.',
        httpStatus: 503,
        reasonTag: 'dlp.provider_missing',
      });
    }

    const timeoutMs = options.dlpTimeoutMs ?? 300;
    const maxConcurrency = Math.max(1, options.dlpMaxConcurrency ?? 6);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    const uniqueTexts = new Map<string, DlpSlot[]>();
    for (const slot of acc.dlpSlots) {
      const bucket = uniqueTexts.get(slot.rawText);
      if (bucket) bucket.push(slot);
      else uniqueTexts.set(slot.rawText, [slot]);
    }

    const workQueue = [...uniqueTexts.entries()];
    let cursor = 0;
    let dlpCalls = 0;
    let dlpEntitiesDetected = 0;
    let firstFailure: Result<never> | null = null;

    const worker = async (): Promise<void> => {
      while (cursor < workQueue.length && !firstFailure && !combinedSignal.aborted) {
        const myIndex = cursor++;
        const [rawText, slots] = workQueue[myIndex]!;

        dlpCalls += 1;
        const res = await this.dlpProvider!.anonymizeText(rawText, combinedSignal);
        if (combinedSignal.aborted) return;
        if (!res.ok) {
          if (!firstFailure) firstFailure = res;
          return;
        }

        const { anonymizedText, entitiesDetected } = res.value;
        dlpEntitiesDetected += entitiesDetected;

        for (const slot of slots) {
          slot.target[slot.key] = anonymizedText;
          if (entitiesDetected > 0) {
            acc.redactedFields.add(`${slot.path}[dlp]`);
          }
        }
      }
    };

    const workerCount = Math.min(maxConcurrency, workQueue.length);
    const stopped = () => err({
      code: 'DLP_UNAVAILABLE' as const, publicMessage: 'Data protection service is temporarily unavailable.',
      httpStatus: 503 as const, reasonTag: 'dlp.interrupted',
    });
    if (combinedSignal.aborted) return stopped();
    // Enforce the deadline even for a provider that ignores cancellation.
    let onAbort!: () => void;
    const interrupted = new Promise<void>((resolve) => { onAbort = resolve; });
    combinedSignal.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([Promise.all(Array.from({ length: workerCount }, () => worker())), interrupted]);
      if (combinedSignal.aborted) return stopped();
    } catch {
      return stopped();
    } finally {
      combinedSignal.removeEventListener('abort', onAbort);
    }

    if (firstFailure) return firstFailure;

    return ok({
      dlpApplied: true,
      dlpCalls,
      dlpEntitiesDetected,
    });
  }
}

function projectRootRecord(
  contract: AnyContract,
  record: Record<string, unknown>,
  directive: ProtectionDirective,
  arrayItemFilters: Readonly<Record<string, ArrayItemFilter>> | undefined,
  acc: ProjectionAccumulator,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const properties = contract.readSchema.properties as Record<string, TSchema>;

  for (const [key, propSchema] of Object.entries(properties)) {
    if (!directive.allowedFields.has(key)) {
      acc.redactedFields.add(key);
      continue;
    }

    const entry = contract.index.fields.get(key);
    if (entry?.meta.sensitivity === 'RESTRICTED' && directive.stripRestricted) {
      acc.redactedFields.add(key);
      continue;
    }

    const rawValue = record[key];

    if (propSchema.type === 'array' && propSchema.items) {
      const arr = Array.isArray(rawValue) ? rawValue : [];
      const itemSchema = propSchema.items as TSchema;
      const itemFilter = arrayItemFilters?.[key];
      const projectedArr: unknown[] = [];

      for (const rawItem of arr) {
        if (itemSchema.type === 'object' && itemSchema.properties) {
          if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
          const itemObj = rawItem as Record<string, unknown>;

          if (itemFilter && !itemFilter(itemObj, directive)) {
            acc.redactedFields.add(`${key}[filtered]`);
            continue;
          }

          projectedArr.push(
            projectNestedObject(
              contract,
              `${key}[]`,
              itemSchema as TObject,
              itemObj,
              directive,
              acc,
            ),
          );
        } else {
          const path = `${key}[]`;
          const leafVal = projectLeafValue(contract, path, rawItem, directive, acc);
          if (!leafVal.omit) projectedArr.push(leafVal.value);
        }
      }

      out[key] = projectedArr;
      continue;
    }

    if (propSchema.type === 'object' && propSchema.properties) {
      if (rawValue === null || rawValue === undefined) {
        out[key] = null;
      } else if (typeof rawValue === 'object' && !Array.isArray(rawValue)) {
        out[key] = projectNestedObject(
          contract,
          key,
          propSchema as TObject,
          rawValue as Record<string, unknown>,
          directive,
          acc,
        );
      }
      continue;
    }

    const leaf = projectLeafValue(contract, key, rawValue, directive, acc);
    if (leaf.omit) continue;

    out[key] = leaf.value;
    if (leaf.needsDlp && typeof leaf.value === 'string') {
      acc.dlpSlots.push({
        target: out,
        key,
        path: key,
        rawText: leaf.value,
      });
    }
  }

  return out;
}

function projectNestedObject(
  contract: AnyContract,
  prefixPath: string,
  schema: TObject,
  obj: Record<string, unknown>,
  directive: ProtectionDirective,
  acc: ProjectionAccumulator,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const properties = schema.properties as Record<string, TSchema>;

  for (const [childKey] of Object.entries(properties)) {
    const fullPath = `${prefixPath}.${childKey}`;
    const leaf = projectLeafValue(contract, fullPath, obj[childKey], directive, acc);
    if (leaf.omit) continue;

    out[childKey] = leaf.value;
    if (leaf.needsDlp && typeof leaf.value === 'string') {
      acc.dlpSlots.push({
        target: out,
        key: childKey,
        path: fullPath,
        rawText: leaf.value,
      });
    }
  }

  return out;
}

function projectLeafValue(
  contract: AnyContract,
  path: string,
  rawValue: unknown,
  directive: ProtectionDirective,
  acc: ProjectionAccumulator,
): { readonly omit: boolean; readonly value: unknown; readonly needsDlp: boolean } {
  const entry = contract.index.fields.get(path);
  if (!entry) {
    return { omit: true, value: undefined, needsDlp: false };
  }

  const { meta } = entry;

  if (meta.sensitivity === 'RESTRICTED' && directive.stripRestricted) {
    acc.redactedFields.add(path);
    return { omit: true, value: undefined, needsDlp: false };
  }

  const normalized = rawValue instanceof Date ? rawValue.toISOString() : rawValue;

  if (!directive.allowRawPii && meta.mask !== 'none') {
    const masked = applyStructuredMask(normalized, meta.mask);
    if (masked.masked) {
      acc.redactedFields.add(path);
    }
    return { omit: masked.omit, value: masked.value, needsDlp: false };
  }

  if (meta.auditAccess && normalized !== null && normalized !== undefined) {
    acc.accessedFields.add(path);
  }

  const needsDlp =
    directive.runDlpOnFreeText &&
    meta.freeText &&
    typeof normalized === 'string' &&
    normalized.trim().length > 0;

  return { omit: false, value: normalized, needsDlp };
}
