import type {
  AccessChannel,
  Result,
  SecurityContext,
  SecurityError,
} from '@accesskit/contract';
import type {
  AnyContract,
  CompiledSqlWhere,
  ProtectionDirective,
} from '@accesskit/authz-casl';
import type {
  ArrayItemFilter,
  ProtectedOutput,
} from '@accesskit/protect';

export interface SqlQueryable {
  query<R = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ readonly rows: readonly R[] }>;
}

export interface TransactionRunner<TTx extends SqlQueryable = SqlQueryable> {
  withTransaction<T>(fn: (tx: TTx) => Promise<T>): Promise<T>;
}

export interface AuditEvent {
  readonly ctx: SecurityContext;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly decision: 'allow' | 'deny';
  readonly reasonTag: string;
  readonly accessedFields: readonly string[];
  readonly redactedFields: readonly string[];
  readonly dlpApplied: boolean;
}

export interface AuditSink<TTx extends SqlQueryable = SqlQueryable> {
  record(event: AuditEvent, tx?: TTx): Promise<Result<void>>;
}

export interface EnforcerConfig<TTx extends SqlQueryable = SqlQueryable> {
  readonly auditSink: AuditSink<TTx>;
  readonly readAuditMode?: 'fail_closed' | 'best_effort';
  readonly defaultDlpTimeoutMs?: number;
  readonly defaultDlpMaxConcurrency?: number;
}

export interface EnforceListParams<TRecord extends Record<string, unknown>> {
  readonly ctx: SecurityContext;
  readonly contract: AnyContract;
  readonly action: string;
  readonly signal?: AbortSignal;
  readonly requestedLimit?: number;
  readonly tableAlias?: string;
  readonly arrayItemFilters?: Readonly<Record<string, ArrayItemFilter>>;
  readonly dlpTimeoutMs?: number;
  readonly loadPage: (args: {
    readonly sqlWhere: CompiledSqlWhere;
    readonly limit: number;
    readonly signal?: AbortSignal;
  }) => Promise<{ readonly rows: readonly TRecord[]; readonly nextCursor: string | null }>;
}

export interface EnforceReadParams<TRecord extends Record<string, unknown>> {
  readonly ctx: SecurityContext;
  readonly contract: AnyContract;
  readonly action: string;
  readonly resourceId: string;
  readonly signal?: AbortSignal;
  readonly arrayItemFilters?: Readonly<Record<string, ArrayItemFilter>>;
  readonly dlpTimeoutMs?: number;
  readonly loadRecord: (signal?: AbortSignal) => Promise<TRecord | null>;
}

export interface EnforceWriteParams<
  TRecord extends Record<string, unknown>,
  TTx extends SqlQueryable = SqlQueryable,
> {
  readonly ctx: SecurityContext;
  readonly contract: AnyContract;
  readonly action: string;
  readonly resourceId: string;
  readonly rawInput: unknown;
  readonly txRunner: TransactionRunner<TTx>;
  readonly signal?: AbortSignal;
  readonly arrayItemFilters?: Readonly<Record<string, ArrayItemFilter>>;
  readonly dlpTimeoutMs?: number;
  readonly loadForUpdate: (tx: TTx, signal?: AbortSignal) => Promise<TRecord | null>;
  readonly applyPatch: (args: {
    readonly tx: TTx;
    readonly current: TRecord;
    readonly patch: Readonly<Record<string, unknown>>;
    readonly permittedFields: readonly string[];
    readonly expectedVersion: number;
    readonly signal?: AbortSignal;
  }) => Promise<TRecord | null>;
}

export type EnforceResult = Result<ProtectedOutput, SecurityError>;

export interface ShadowProjectionDiff {
  readonly rows: number;
  readonly order: number;
  readonly elements: number;
  readonly legacyOnly: number;
  readonly akOnly: number;
  readonly values: number;
  readonly masks: number;
  readonly cursor: number;
}

export interface ShadowDiffSummary {
  readonly projection?: ShadowProjectionDiff;
  readonly action: string;
  readonly channel: AccessChannel;
  readonly decisionMatch: boolean;
  readonly legacyAllowed: boolean;
  readonly akAllowed: boolean;
  readonly legacyOnlyFields: readonly string[];
  readonly akOnlyFields: readonly string[];
  readonly akDurationMs: number;
}

export type { ProtectionDirective };
