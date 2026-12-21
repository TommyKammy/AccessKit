import type { TSchema } from '@sinclair/typebox';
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
  readonly write: (value: string) => void;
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
          slot.write(anonymizedText);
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

// The schema compiler restricts scalar alternatives to these JSON types.
// Check actual values before masking, queuing DLP or writing into the output.
function matchesScalar(schema: TSchema, value: unknown): boolean {
  if (schema.anyOf) return schema.anyOf.some((variant: TSchema) => matchesScalar(variant, value));
  if (schema.const !== undefined && value !== schema.const) return false;
  switch (schema.type) {
    case 'null': return value === null;
    case 'boolean': return typeof value === 'boolean';
    case 'string': return typeof value === 'string';
    case 'number': return Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    default: return false;
  }
}

function projectRootRecord(
  contract: AnyContract,
  record: Record<string, unknown>,
  directive: ProtectionDirective,
  arrayItemFilters: Readonly<Record<string, ArrayItemFilter>> | undefined,
  acc: ProjectionAccumulator,
): Record<string, unknown> {
  // Ancestors of explicit grants are traversal-only. Only an actual grant
  // may be inherited by the other properties of an object or array item.
  const traversal = new Set<string>();
  for (const path of directive.allowedFields) {
    for (const separator of path.matchAll(/\.|\[\]/g)) {
      traversal.add(path.slice(0, separator.index));
    }
  }

  // Decide before touching a DTO getter or reading an array element.
  function access(path: string, inherited: boolean): 'grant' | 'traverse' | 'omit' {
    const meta = contract.index.fields.get(path)?.meta;
    const granted = inherited || directive.allowedFields.has(path);
    if ((!granted && !traversal.has(path)) || directive.deniedPaths?.has(path) ||
        (meta?.sensitivity === 'RESTRICTED' && directive.stripRestricted) ||
        (meta?.mask === 'remove' && !directive.allowRawPii)) {
      acc.redactedFields.add(path);
      return 'omit';
    }
    return granted ? 'grant' : 'traverse';
  }

  function project(schema: TSchema, path: string, raw: unknown, granted: boolean, write: (value: unknown) => void): void {
    const meta = contract.index.fields.get(path)?.meta;
    const value = raw instanceof Date && Number.isFinite(raw.getTime()) ? raw.toISOString() : raw;
    if (schema.type !== 'object' && schema.type !== 'array' && !matchesScalar(schema, value)) {
      if (value !== undefined) acc.redactedFields.add(path);
      return;
    }
    if (meta && !directive.allowRawPii && meta.mask !== 'none') {
      const masked = applyStructuredMask(value, meta.mask);
      if (masked.masked) acc.redactedFields.add(path);
      if (!masked.omit) write(masked.value);
      return;
    }
    if (meta?.auditAccess && value != null) acc.accessedFields.add(path);

    if (schema.type === 'array' && schema.items) {
      const items: unknown[] = [];
      write(items);
      if (!Array.isArray(value)) return;

      const itemSchema = schema.items as TSchema;
      const itemPath = path + '[]';
      const itemAccess = access(itemPath, granted);
      if (itemAccess === 'omit') return;
      const filter = arrayItemFilters?.[path];
      for (const item of value) {
        if (itemSchema.type === 'object') {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          if (filter && !filter(item, directive)) {
            acc.redactedFields.add(path + '[filtered]');
            continue;
          }
        }
        // Omitted elements take no slot. Pending DLP results reserve their index
        // immediately so filtering and asynchronous completion cannot reorder items.
        const index = items.length;
        project(itemSchema, itemPath, item, itemAccess === 'grant', projected => { items[index] = projected; });
      }
      return;
    }

    if (schema.type === 'object' && schema.properties) {
      if (value == null) {
        write(null);
      } else if (typeof value === 'object' && !Array.isArray(value)) {
        write(projectObject(schema, path, value as Record<string, unknown>, granted));
      }
      return;
    }

    if (!meta) return;
    if (directive.runDlpOnFreeText && meta.freeText && typeof value === 'string' && value.trim().length > 0) {
      write(null);
      acc.dlpSlots.push({ write, path, rawText: value });
    } else {
      write(value);
    }
  }

  function projectObject(schema: TSchema, prefix: string, source: Record<string, unknown>, inherited: boolean) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries<TSchema>(schema.properties)) {
      const path = prefix ? prefix + '.' + key : key;
      const childAccess = access(path, inherited);
      if (childAccess === 'omit') continue;
      project(child, path, source[key], childAccess === 'grant', projected => { out[key] = projected; });
    }
    return out;
  }

  return projectObject(contract.readSchema, '', record, false);
}
