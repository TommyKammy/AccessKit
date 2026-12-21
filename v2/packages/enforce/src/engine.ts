import { Value } from '@sinclair/typebox/value';
import { err, ok, type SecurityError } from '@accesskit/contract';
import type { CaslAuthzProvider } from '@accesskit/authz-casl';
import type { JsonProtector, ListItemWithDirective } from '@accesskit/protect';
import { EnforceTelemetry } from './telemetry.js';
import type {
  AuditEvent,
  EnforceListParams,
  EnforceReadParams,
  EnforceResult,
  EnforcerConfig,
  EnforceWriteParams,
  SqlQueryable,
} from './types.js';

export class AccessKitEnforcer<TTx extends SqlQueryable = SqlQueryable> {
  private readonly telemetry = new EnforceTelemetry();
  private readonly readAuditMode: 'fail_closed' | 'best_effort';
  private readonly defaultDlpTimeoutMs: number;
  private readonly defaultDlpMaxConcurrency: number;

  constructor(
    private readonly authz: CaslAuthzProvider,
    private readonly protector: JsonProtector,
    private readonly config: EnforcerConfig<TTx>,
  ) {
    this.readAuditMode = config.readAuditMode ?? 'fail_closed';
    this.defaultDlpTimeoutMs = config.defaultDlpTimeoutMs ?? 300;
    this.defaultDlpMaxConcurrency = config.defaultDlpMaxConcurrency ?? 6;
  }

  async enforceList<TRecord extends Record<string, unknown>>(
    params: EnforceListParams<TRecord>,
  ): Promise<EnforceResult> {
    const { ctx, contract, action } = params;
    const t0 = performance.now();

    return this.telemetry.withSpan(
      `accesskit.list.${contract.name}`,
      {
        action,
        resourceType: contract.name,
        channel: ctx.channel,
        delegated: Boolean(ctx.actor),
        policyVersion: ctx.policyVersion,
      },
      async (span) => {
        const evaluated = this.authz.evaluate(ctx);
        const maxItems = contract.channelDefaults[ctx.channel].maxItemsPerCall;
        const limit = clampLimit(params.requestedLimit, maxItems);

        const sqlRes = this.authz.compileListWhere(
          ctx,
          contract,
          { tableAlias: params.tableAlias, startParamIndex: 1 },
          evaluated,
        );
        if (!sqlRes.ok) {
          await this.recordReadAudit({
            ctx,
            action,
            resourceType: contract.name,
            resourceId: null,
            decision: 'deny',
            reasonTag: sqlRes.error.reasonTag,
            accessedFields: [],
            redactedFields: [],
            dlpApplied: false,
          });
          this.telemetry.recordOutcome(span, {
            action,
            resourceType: contract.name,
            channel: ctx.channel,
            delegated: evaluated.delegated,
            policyVersion: ctx.policyVersion,
            decision: 'deny',
            reasonTag: sqlRes.error.reasonTag,
            dlpApplied: false,
            dlpCalls: 0,
            dlpEntitiesDetected: 0,
            itemCount: 0,
            byteLength: 0,
            durationMs: performance.now() - t0,
          });
          return sqlRes;
        }

        const { rows, nextCursor } = await params.loadPage({
          sqlWhere: sqlRes.value,
          limit,
          signal: params.signal,
        });

        const listEntries: ListItemWithDirective[] = [];
        for (const row of rows) {
          const authzRes = this.authz.authorizeRead(ctx, contract, row, evaluated);
          if (!authzRes.ok) {
            await this.recordReadAudit({
              ctx,
              action,
              resourceType: contract.name,
              resourceId: extractId(row),
              decision: 'deny',
              reasonTag: `enforce.list.row_mismatch.${authzRes.error.reasonTag}`,
              accessedFields: [],
              redactedFields: [],
              dlpApplied: false,
            });
            this.telemetry.recordOutcome(span, {
              action,
              resourceType: contract.name,
              channel: ctx.channel,
              delegated: evaluated.delegated,
              policyVersion: ctx.policyVersion,
              decision: 'deny',
              reasonTag: authzRes.error.reasonTag,
              dlpApplied: false,
              dlpCalls: 0,
              dlpEntitiesDetected: 0,
              itemCount: 0,
              byteLength: 0,
              durationMs: performance.now() - t0,
            });
            return authzRes;
          }
          listEntries.push({ record: row, directive: authzRes.value });
        }

        const protRes = await this.protector.protectList(
          contract,
          listEntries,
          nextCursor,
          maxItems,
          {
            signal: params.signal,
            arrayItemFilters: params.arrayItemFilters,
            dlpTimeoutMs: params.dlpTimeoutMs ?? this.defaultDlpTimeoutMs,
            dlpMaxConcurrency: this.defaultDlpMaxConcurrency,
          },
        );
        if (!protRes.ok) {
          await this.recordReadAudit({
            ctx,
            action,
            resourceType: contract.name,
            resourceId: null,
            decision: 'deny',
            reasonTag: protRes.error.reasonTag,
            accessedFields: [],
            redactedFields: [],
            dlpApplied: false,
          });
          this.telemetry.recordOutcome(span, {
            action,
            resourceType: contract.name,
            channel: ctx.channel,
            delegated: evaluated.delegated,
            policyVersion: ctx.policyVersion,
            decision: 'error',
            reasonTag: protRes.error.reasonTag,
            dlpApplied: false,
            dlpCalls: 0,
            dlpEntitiesDetected: 0,
            itemCount: 0,
            byteLength: 0,
            durationMs: performance.now() - t0,
          });
          return protRes;
        }

        const ev = protRes.value.evidence;
        const auditRes = await this.recordReadAudit({
          ctx,
          action,
          resourceType: contract.name,
          resourceId: null,
          decision: 'allow',
          reasonTag: `enforce.list.ok_${ev.itemCount}`,
          accessedFields: ev.accessedFields,
          redactedFields: ev.redactedFields,
          dlpApplied: ev.dlpApplied,
        });
        if (!auditRes.ok) {
          this.telemetry.recordOutcome(span, {
            action,
            resourceType: contract.name,
            channel: ctx.channel,
            delegated: evaluated.delegated,
            policyVersion: ctx.policyVersion,
            decision: 'error',
            reasonTag: auditRes.error.reasonTag,
            dlpApplied: ev.dlpApplied,
            dlpCalls: ev.dlpCalls,
            dlpEntitiesDetected: ev.dlpEntitiesDetected,
            itemCount: 0,
            byteLength: 0,
            durationMs: performance.now() - t0,
          });
          return auditRes;
        }

        this.telemetry.recordOutcome(span, {
          action,
          resourceType: contract.name,
          channel: ctx.channel,
          delegated: evaluated.delegated,
          policyVersion: ctx.policyVersion,
          decision: 'allow',
          reasonTag: 'enforce.list.ok',
          dlpApplied: ev.dlpApplied,
          dlpCalls: ev.dlpCalls,
          dlpEntitiesDetected: ev.dlpEntitiesDetected,
          itemCount: ev.itemCount,
          byteLength: ev.byteLength,
          durationMs: performance.now() - t0,
        });
        return protRes;
      },
    );
  }

  async enforceRead<TRecord extends Record<string, unknown>>(
    params: EnforceReadParams<TRecord>,
  ): Promise<EnforceResult> {
    const { ctx, contract, action, resourceId } = params;
    const t0 = performance.now();

    return this.telemetry.withSpan(
      `accesskit.read.${contract.name}`,
      {
        action,
        resourceType: contract.name,
        channel: ctx.channel,
        delegated: Boolean(ctx.actor),
        policyVersion: ctx.policyVersion,
      },
      async (span) => {
        const evaluated = this.authz.evaluate(ctx);
        const record = await params.loadRecord(params.signal);

        if (!record) {
          const notFound = notFoundError('enforce.read.not_found');
          this.telemetry.recordOutcome(span, {
            action,
            resourceType: contract.name,
            channel: ctx.channel,
            delegated: evaluated.delegated,
            policyVersion: ctx.policyVersion,
            decision: 'deny',
            reasonTag: notFound.reasonTag,
            dlpApplied: false,
            dlpCalls: 0,
            dlpEntitiesDetected: 0,
            itemCount: 0,
            byteLength: 0,
            durationMs: performance.now() - t0,
          });
          return err(notFound);
        }

        const authzRes = this.authz.authorizeRead(ctx, contract, record, evaluated);
        if (!authzRes.ok) {
          await this.recordReadAudit({
            ctx,
            action,
            resourceType: contract.name,
            resourceId,
            decision: 'deny',
            reasonTag: authzRes.error.reasonTag,
            accessedFields: [],
            redactedFields: [],
            dlpApplied: false,
          });
          this.telemetry.recordOutcome(span, {
            action,
            resourceType: contract.name,
            channel: ctx.channel,
            delegated: evaluated.delegated,
            policyVersion: ctx.policyVersion,
            decision: 'deny',
            reasonTag: authzRes.error.reasonTag,
            dlpApplied: false,
            dlpCalls: 0,
            dlpEntitiesDetected: 0,
            itemCount: 0,
            byteLength: 0,
            durationMs: performance.now() - t0,
          });
          return authzRes;
        }

        const protRes = await this.protector.protectRead(contract, record, authzRes.value, {
          signal: params.signal,
          arrayItemFilters: params.arrayItemFilters,
          dlpTimeoutMs: params.dlpTimeoutMs ?? this.defaultDlpTimeoutMs,
          dlpMaxConcurrency: this.defaultDlpMaxConcurrency,
        });
        if (!protRes.ok) {
          await this.recordReadAudit({
            ctx,
            action,
            resourceType: contract.name,
            resourceId,
            decision: 'deny',
            reasonTag: protRes.error.reasonTag,
            accessedFields: [],
            redactedFields: [],
            dlpApplied: false,
          });
          this.telemetry.recordOutcome(span, {
            action,
            resourceType: contract.name,
            channel: ctx.channel,
            delegated: evaluated.delegated,
            policyVersion: ctx.policyVersion,
            decision: 'error',
            reasonTag: protRes.error.reasonTag,
            dlpApplied: false,
            dlpCalls: 0,
            dlpEntitiesDetected: 0,
            itemCount: 0,
            byteLength: 0,
            durationMs: performance.now() - t0,
          });
          return protRes;
        }

        const ev = protRes.value.evidence;
        const auditRes = await this.recordReadAudit({
          ctx,
          action,
          resourceType: contract.name,
          resourceId,
          decision: 'allow',
          reasonTag: 'enforce.read.ok',
          accessedFields: ev.accessedFields,
          redactedFields: ev.redactedFields,
          dlpApplied: ev.dlpApplied,
        });
        if (!auditRes.ok) {
          this.telemetry.recordOutcome(span, {
            action,
            resourceType: contract.name,
            channel: ctx.channel,
            delegated: evaluated.delegated,
            policyVersion: ctx.policyVersion,
            decision: 'error',
            reasonTag: auditRes.error.reasonTag,
            dlpApplied: ev.dlpApplied,
            dlpCalls: ev.dlpCalls,
            dlpEntitiesDetected: ev.dlpEntitiesDetected,
            itemCount: 0,
            byteLength: 0,
            durationMs: performance.now() - t0,
          });
          return auditRes;
        }

        this.telemetry.recordOutcome(span, {
          action,
          resourceType: contract.name,
          channel: ctx.channel,
          delegated: evaluated.delegated,
          policyVersion: ctx.policyVersion,
          decision: 'allow',
          reasonTag: 'enforce.read.ok',
          dlpApplied: ev.dlpApplied,
          dlpCalls: ev.dlpCalls,
          dlpEntitiesDetected: ev.dlpEntitiesDetected,
          itemCount: 1,
          byteLength: ev.byteLength,
          durationMs: performance.now() - t0,
        });
        return protRes;
      },
    );
  }

  async enforceWrite<TRecord extends Record<string, unknown>>(
    params: EnforceWriteParams<TRecord, TTx>,
  ): Promise<EnforceResult> {
    const { ctx, contract, action, resourceId } = params;
    const t0 = performance.now();

    return this.telemetry.withSpan(
      `accesskit.write.${contract.name}`,
      {
        action,
        resourceType: contract.name,
        channel: ctx.channel,
        delegated: Boolean(ctx.actor),
        policyVersion: ctx.policyVersion,
      },
      async (span) => {
        if (!Value.Check(contract.patchSchema, params.rawInput)) {
          const valErr = validationError('enforce.write.schema_invalid');
          this.telemetry.recordOutcome(span, {
            action,
            resourceType: contract.name,
            channel: ctx.channel,
            delegated: Boolean(ctx.actor),
            policyVersion: ctx.policyVersion,
            decision: 'deny',
            reasonTag: valErr.reasonTag,
            dlpApplied: false,
            dlpCalls: 0,
            dlpEntitiesDetected: 0,
            itemCount: 0,
            byteLength: 0,
            durationMs: performance.now() - t0,
          });
          return err(valErr);
        }

        const inputObj = params.rawInput as Record<string, unknown>;
        const expectedVersion = inputObj[contract.versionColumn];
        if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion)) {
          return err(validationError('enforce.write.missing_version'));
        }

        const patch: Record<string, unknown> = {};
        const requestedFields: string[] = [];
        for (const [k, v] of Object.entries(inputObj)) {
          if (k === contract.versionColumn || v === undefined) continue;
          patch[k] = v;
          requestedFields.push(k);
        }

        if (requestedFields.length === 0) {
          return err(validationError('enforce.write.empty_patch'));
        }

        const evaluated = this.authz.evaluate(ctx);

        class AbortTxWithResult extends Error {
          constructor(readonly result: EnforceResult) {
            super('abort_tx');
          }
        }

        let finalResult: EnforceResult;
        try {
          finalResult = await params.txRunner.withTransaction(async (tx) => {
            // A deny may commit only after its audit succeeds, just like an allow.
            const recordDecision = async (event: Pick<AuditEvent,
              'decision' | 'reasonTag' | 'accessedFields' | 'redactedFields' | 'dlpApplied'>) => {
              try {
                const audit = await this.config.auditSink.record({
                  ctx, action, resourceType: contract.name, resourceId, ...event,
                }, tx);
                if (audit.ok === true) return;
              } catch {
                // Do not forward adapter exceptions or database details to the transport.
              }
              throw new AbortTxWithResult(err({
                code: 'AUDIT_UNAVAILABLE', publicMessage: 'Security audit service is unavailable.',
                httpStatus: 503, reasonTag: 'audit.write_failed',
              }));
            };

            const current = await params.loadForUpdate(tx, params.signal);
            if (!current) {
              throw new AbortTxWithResult(err(notFoundError('enforce.write.not_found')));
            }

            const writeAuthz = this.authz.authorizeWriteFields(
              ctx,
              contract,
              current,
              requestedFields,
              evaluated,
            );
            if (!writeAuthz.ok) {
              await recordDecision({
                decision: 'deny',
                reasonTag: writeAuthz.error.reasonTag,
                accessedFields: [],
                redactedFields: [],
                dlpApplied: false,
              });
              return writeAuthz;
            }

            if (current[contract.versionColumn] !== expectedVersion) {
              throw new AbortTxWithResult(err(conflictError('enforce.write.version_conflict')));
            }

            const updated = await params.applyPatch({
              tx,
              current,
              patch,
              permittedFields: writeAuthz.value.permittedWriteFields,
              expectedVersion,
              signal: params.signal,
            });
            if (!updated) {
              throw new AbortTxWithResult(err(conflictError('enforce.write.concurrent_update')));
            }

            const readDir = this.authz.authorizeRead(ctx, contract, updated, evaluated);
            if (!readDir.ok) {
              throw new AbortTxWithResult(readDir);
            }

            const protRes = await this.protector.protectRead(contract, updated, readDir.value, {
              signal: params.signal,
              arrayItemFilters: params.arrayItemFilters,
              dlpTimeoutMs: params.dlpTimeoutMs ?? this.defaultDlpTimeoutMs,
              dlpMaxConcurrency: this.defaultDlpMaxConcurrency,
            });
            if (!protRes.ok) {
              throw new AbortTxWithResult(protRes);
            }

            const ev = protRes.value.evidence;
            await recordDecision({
              decision: 'allow',
              reasonTag: 'enforce.write.ok',
              accessedFields: [...new Set([...ev.accessedFields, ...writeAuthz.value.permittedWriteFields])],
              redactedFields: ev.redactedFields,
              dlpApplied: ev.dlpApplied,
            });

            return protRes;
          });
        } catch (e) {
          if (e instanceof AbortTxWithResult) {
            finalResult = e.result;
          } else {
            throw e;
          }
        }

        if (finalResult.ok) {
          const ev = finalResult.value.evidence;
          this.telemetry.recordOutcome(span, {
            action,
            resourceType: contract.name,
            channel: ctx.channel,
            delegated: evaluated.delegated,
            policyVersion: ctx.policyVersion,
            decision: 'allow',
            reasonTag: 'enforce.write.ok',
            dlpApplied: ev.dlpApplied,
            dlpCalls: ev.dlpCalls,
            dlpEntitiesDetected: ev.dlpEntitiesDetected,
            itemCount: 1,
            byteLength: ev.byteLength,
            durationMs: performance.now() - t0,
          });
        } else {
          this.telemetry.recordOutcome(span, {
            action,
            resourceType: contract.name,
            channel: ctx.channel,
            delegated: evaluated.delegated,
            policyVersion: ctx.policyVersion,
            decision: finalResult.error.httpStatus >= 500 ? 'error' : 'deny',
            reasonTag: finalResult.error.reasonTag,
            dlpApplied: false,
            dlpCalls: 0,
            dlpEntitiesDetected: 0,
            itemCount: 0,
            byteLength: 0,
            durationMs: performance.now() - t0,
          });
        }

        return finalResult;
      },
    );
  }

  private async recordReadAudit(event: AuditEvent) {
    const res = await this.config.auditSink.record(event);
    if (!res.ok && this.readAuditMode === 'best_effort') {
      return ok(undefined);
    }
    return res;
  }
}

function clampLimit(requested: number | undefined, maxItems: number): number {
  if (requested === undefined || !Number.isInteger(requested) || requested < 1) {
    return Math.min(20, maxItems);
  }
  return Math.min(requested, maxItems);
}

function extractId(record: Record<string, unknown>): string | null {
  return typeof record.id === 'string' ? record.id : null;
}

function notFoundError(reasonTag: string): SecurityError {
  return {
    code: 'RESOURCE_NOT_FOUND',
    publicMessage: 'Resource not found.',
    httpStatus: 404,
    reasonTag,
  };
}

function validationError(reasonTag: string): SecurityError {
  return {
    code: 'VALIDATION_FAILED',
    publicMessage: 'Request validation failed.',
    httpStatus: 400,
    reasonTag,
  };
}

function conflictError(reasonTag: string): SecurityError {
  return {
    code: 'CONFLICT_VERSION',
    publicMessage: 'Resource version conflict.',
    httpStatus: 409,
    reasonTag,
  };
}
