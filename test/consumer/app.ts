// Type check run inside the throwaway consumer of scripts/package-check.mjs (Q03): the published
// .d.ts files, resolved from the installed tarballs with the consumer's own strict settings.
// Not executed; `tsc --noEmit` must pass with zero errors (the @ts-expect-error lines included).
import {
  authorize,
  compilePolicy,
  REASON_CODES,
  type AuthorizationDecision,
  type AuthorizationRequest,
  type CatalogDefinition,
  type CompiledPolicy,
  type PolicyDefinition,
  type PrincipalSnapshot,
  type ReasonCode,
  type RuleMatchProvider,
} from '@accesskit/core';
import { createCaslProvider, PROVIDER_VERSION } from '@accesskit/provider-casl';
import {
  compileProtectionProfile,
  outputSchemaOf,
  projectRead,
  protectRead,
  validateWrite,
  writeSchemaOf,
  type CompiledProtection,
  type FieldSource,
  type FlatDto,
  type ProjectionResult,
  type ProtectedResponse,
  type ProtectionErrorCode,
  type WriteErrorCode,
  type WriteSchema,
  type WriteTarget,
  type WriteValidationResult,
} from '@accesskit/protector-json';
import { describeAction, planAccess, type ActionDescription, type QueryPlan } from '@accesskit/core';
import {
  createOwner,
  enforceRead,
  enforceWrite,
  METRIC_NAMES,
  type AbortSignalLike,
  type DecisionRecord,
  type DlpRecord,
  type MetricName,
  type MetricsPort,
  type ReadEvidence,
  type WriteEvidence,
  type FinalCheckContext,
  type FinalCheckVerdict,
  type Owner,
  type ReadEnforcement,
  type ReadPlan,
  type WriteEnforcement,
  type WritePlan,
} from '@accesskit/enforcement';
import { validateAuditEvent, type AbortSignalLike as AuditSignal, type AuditDeliveryResult, type AuditEvent, type AuditSink } from '@accesskit/audit';
import { createRetracedSink, retracedEventOf, type FetchLike, type RetracedEvent } from '@accesskit/audit/retraced';
import { emailDetector, findEmails, EMAIL_DETECTOR_VERSION } from '@accesskit/dlp-detectors/email';
import { phoneDetector, findPhones, PHONE_DETECTOR_VERSION } from '@accesskit/dlp-detectors/phone';
import { codePointRangeToUtf16, isRangeOf } from '@accesskit/dlp-detectors/offsets';
import { secretlintDetector, SECRETLINT_DETECTOR_VERSION, SECRETLINT_RULE_IDS } from '@accesskit/dlp-secretlint';
import { compileDlpProfile, createScanner, type AbortSignalLike as DlpSignal, type DetectorPort, type DlpScanner, type DlpScanResult, type RegisteredDetector } from '@accesskit/dlp';

declare const policy: PolicyDefinition;
declare const catalog: CatalogDefinition;
declare const request: AuthorizationRequest;

const provider: RuleMatchProvider = createCaslProvider();
const version: string = PROVIDER_VERSION;

const result = compilePolicy(
  policy,
  { id: 'p', revision: 1, digest: 'sha256:x', semanticsVersion: 'strict/1' },
  catalog,
  { id: 'c', revision: 1, digest: 'sha256:y' },
  provider,
);

export function fieldsOf(compiled: CompiledPolicy): readonly string[] {
  const d: AuthorizationDecision = authorize(compiled, request);
  if (d.outcome === 'allow') return d.fields;
  const reason: ReasonCode = d.reasonCode;
  // @ts-expect-error fields exist only on an allow
  void d.fields;
  return REASON_CODES.includes(reason) ? [] : [version];
}

if (result.status === 'ok') fieldsOf(result.compiled);

// @ts-expect-error a failed compile has no compiled policy
else void result.compiled;

declare const source: FieldSource;
export function dtoOf(compiled: CompiledPolicy): FlatDto | undefined {
  const d = authorize(compiled, request);
  if (d.outcome !== 'allow') return undefined;
  const p: ProjectionResult = projectRead(compiled, d, source);
  if (p.status === 'ok') return p.dto;
  // @ts-expect-error a failed projection has no dto
  void p.dto;
  const desc: ActionDescription | undefined = describeAction(compiled, 'Ticket', 'read');
  return desc === undefined || outputSchemaOf(compiled, 'Ticket', 'read') === undefined ? undefined : {};
}
// @ts-expect-error the dto is read-only
export const frozen = (dto: FlatDto): void => { dto.title = 'x'; };

export function bytesOf(compiled: CompiledPolicy): Uint8Array | ProtectionErrorCode | undefined {
  const c = compileProtectionProfile(compiled, { profileId: 'p', revision: 1, resourceType: 'Ticket', action: 'read', rules: [{ field: 'internalNote', effect: 'remove' }] });
  if (c.status !== 'ok') return undefined;
  const protection: CompiledProtection = c.protection;
  const d = authorize(compiled, request);
  if (d.outcome !== 'allow') return undefined;
  const inspected = protectRead(protection, d, source, async fields => {
    const texts: readonly string[] = fields.map(f => f.text);
    // @ts-expect-error - an inspector cannot edit the snapshot.
    fields[0]!.text = 'changed';
    if (texts.length === 0) return undefined;
    return { mask: '***', redactions: [], detectorVersions: ['test@1'], findingCount: 0 };
  });
  void inspected.then(result => result.status);
  const r = protectRead(protection, d, source);
  if (r.status !== 'protected') return r.reasonCode;
  const response: ProtectedResponse = r.response;
  return response.copyBytes();
}
declare const target: WriteTarget;
export function changesOf(compiled: CompiledPolicy, input: unknown): FlatDto | WriteErrorCode | undefined {
  const d = authorize(compiled, request);
  if (d.outcome !== 'allow') return undefined;
  const w: WriteValidationResult = validateWrite(compiled, d, target, input);
  if (w.status === 'ok') return w.changes;
  // @ts-expect-error a refused write has no changes
  void w.changes;
  const schema: WriteSchema | undefined = writeSchemaOf(compiled, 'Ticket', 'update');
  return schema?.minProperties === 1 ? w.reasonCode : undefined;
}
// @ts-expect-error the target names the action
export const noAction: WriteTarget = { type: 'Ticket', id: 't', tenantId: 'o', version: '1' };

// @ts-expect-error effects are a closed set
compileProtectionProfile({} as CompiledPolicy, { profileId: 'p', revision: 1, resourceType: 'T', action: 'read', rules: [{ field: 'f', effect: 'hide' }] });

declare const readPlan: ReadPlan;
export async function deliverable(): Promise<Uint8Array | undefined> {
  const r: ReadEnforcement = await enforceRead(readPlan);
  if (r.status === 'deliver') return r.response.copyBytes();
  // @ts-expect-error only a delivered read has a response
  void r.response;
  return r.stage === 'load' && r.reasonCode === 'NOT_FOUND' ? undefined : new Uint8Array();
}
declare const writePlan: WritePlan;
export async function written(): Promise<boolean> {
  const w: WriteEnforcement = await enforceWrite(writePlan);
  if (w.status !== 'committed') {
    // @ts-expect-error only a committed write may carry a response
    void w.response;
    return false;
  }
  return w.response !== undefined || w.responseRefused !== undefined;
}
export async function unknownCommit(): Promise<string | undefined> {
  const w: WriteEnforcement = await enforceWrite(writePlan);
  if (w.status === 'commit_unknown') return w.reasonCode; // HOST_ERROR, ABORTED or DEADLINE_EXCEEDED
  if (w.status === 'refused' && w.stage === 'commit') return w.reasonCode; // aborted before the commit
  return undefined;
}
// E1-02: the final check gets the decision's values and answers true, false or 'stale'.
export const finalCheck = (c: FinalCheckContext): FinalCheckVerdict => (c.accessEpoch === 'e1' && c.resourceVersion === '7' && c.policyRef.revision > 0 ? true : 'stale');
// @ts-expect-error the final check answers a boolean or 'stale', nothing else
export const badVerdict: FinalCheckVerdict = 'retry';
export const owner: Owner = createOwner();
// The shape of the DOM / Node AbortSignal (this consumer has no DOM or Node types): it is an AbortSignalLike.
interface PlatformAbortSignal {
  readonly aborted: boolean;
  readonly reason: any;
  onabort: ((this: PlatformAbortSignal, ev: unknown) => any) | null;
  throwIfAborted(): void;
  addEventListener(type: 'abort', listener: (this: PlatformAbortSignal, ev: unknown) => any, options?: boolean | { once?: boolean; passive?: boolean }): void;
  removeEventListener(type: 'abort', listener: (this: PlatformAbortSignal, ev: unknown) => any, options?: boolean | { capture?: boolean }): void;
}
declare const platformSignal: PlatformAbortSignal;
export const signal: AbortSignalLike = platformSignal;
// @ts-expect-error a signal needs the listener methods
export const notASignal: AbortSignalLike = { aborted: false };

// E1-03: every result carries its evidence; a port of contracts/11 §3's shape is a MetricsPort.
export const evidenceOf = (r: ReadEnforcement): ReadEvidence => r.evidence;
export const writeEvidenceOf = (w: WriteEnforcement): WriteEvidence => w.evidence;
export const confirmed = (e: ReadEvidence): 'final_check' | 'decision' | undefined => e.confirmedBy;
export const decisionOf = (e: ReadEvidence): DecisionRecord | undefined => e.decision;
export const names: readonly MetricName[] = METRIC_NAMES;
interface ContractMetricsPort {
  increment(name: 'authz_decision' | 'provider_error' | 'stale_retry' | 'dlp_result' | 'protection_blocked',
            labels: Readonly<{ outcome?: string; reasonCode?: string; detectorId?: string; profileId?: string }>): void;
}
declare const contractPort: ContractMetricsPort;
export const port: MetricsPort = contractPort;
export const meteredPlan: ReadPlan = { ...({} as ReadPlan), metrics: { increment: (name, labels) => void [name, labels.operation, labels.stage] } };
// @ts-expect-error the evidence holds no principal ID
export const principalIdOf = (d: DecisionRecord): string => d.principalId;
// @ts-expect-error a counter's name is one of METRIC_NAMES
export const badName: MetricName = 'tenant_requests';

// @ts-expect-error a read plan needs a protection (the read's type and action)
export const noProtection: ReadPlan = { compiled: {} as CompiledPolicy, resourceId: 't', principal: {} as never, expectedAccessEpoch: 'e', load: () => undefined };

// I1-07: the audit port and the Retraced adapter.
declare const auditInput: unknown;
declare const fetchLike: FetchLike;
declare const auditSignal: AuditSignal;
const auditChecked = validateAuditEvent(auditInput);
export const auditSink: AuditSink = createRetracedSink({ baseUrl: 'https://audit.example.invalid', projectId: 'p', token: 't', fetch: fetchLike });
if (auditChecked.status === 'ok') {
  const ev: AuditEvent = auditChecked.event;
  const body: RetracedEvent | undefined = retracedEventOf(ev);
  void body;
  void auditSink.deliver(ev, { signal: auditSignal }).then((r: AuditDeliveryResult) => {
    if (r.status === 'retry') void (r.reason satisfies string);
  });
} else {
  void (auditChecked.path satisfies string);
}
// @ts-expect-error an event's scope is fixed and read-only
export const rescope = (e: AuditEvent): void => { e.scope.tenantId = 'other'; };
// D2-01: the DLP profile and scanner.
declare const dlpInput: unknown;
declare const dlpSignal: DlpSignal;
declare const detectorPort: DetectorPort;
const dlpChecked = compileDlpProfile(dlpInput);
const registered: RegisteredDetector = { id: 'phone', version: '1', port: detectorPort };
if (dlpChecked.status === 'ok') {
  void createScanner(dlpChecked.profile, [registered]).scan('text', { signal: dlpSignal }).then((r: DlpScanResult) => {
    if (r.status === 'redact' || r.status === 'allow') void (r.text satisfies string);
    // @ts-expect-error a blocked scan has no text
    else if (r.status === 'blocked') void r.text;
  });
} else {
  void (dlpChecked.path satisfies string);
}
// @ts-expect-error the scan needs the host's signal
void createScanner({} as never, []).scan('text');
// D2-01b: enforcement plans take dlp scanners; the evidence carries the DLP record.
declare const dlpScanner: DlpScanner;
export const dlpReadPlan: ReadPlan = { ...({} as ReadPlan), signal: dlpSignal, dlp: dlpScanner };
export const dlpWritePlan: WritePlan = { ...({} as WritePlan), signal: dlpSignal, inputDlp: dlpScanner, respond: { protection: {} as never, dlp: dlpScanner } };
export const dlpOfRead = (e: ReadEvidence): DlpRecord | undefined => e.dlp;
export const dlpOfWrite = (e: WriteEvidence): DlpRecord | undefined => e.dlp ?? e.response?.dlp;
export const redactRanges = (r: DlpScanResult): number => (r.status === 'redact' ? r.ranges.length : 0);
// @ts-expect-error an allow result has no ranges
export const noRanges = (r: Extract<DlpScanResult, { status: 'allow' }>): unknown => r.ranges;
// D2-02a: the fixed detectors register with the scanner; ranges are read-only pairs.
export const fixedDetectors: readonly RegisteredDetector[] = [emailDetector(), phoneDetector()];
export const detectorVersions: readonly [string, string] = [EMAIL_DETECTOR_VERSION, PHONE_DETECTOR_VERSION];
export const contactRanges = (text: string): [number, number][] => [...findEmails(text), ...findPhones(text)];
export const toUtf16 = (text: string): readonly [number, number] | undefined => codePointRangeToUtf16(text, 0, 1);
export const checked: boolean = isRangeOf('text', 0 as unknown, 1 as unknown);
// @ts-expect-error a version is a constant of the detector
export const wrongVersion: '1' = PHONE_DETECTOR_VERSION;
// D2-02b: the Secretlint adapter is a detector like the others; its rule list is read-only.
export const secretDetector: RegisteredDetector = secretlintDetector();
export const secretVersion: `3+secretlint.${string}` = SECRETLINT_DETECTOR_VERSION;
// @ts-expect-error the rule list is read-only
SECRETLINT_RULE_IDS.push('x');
// @ts-expect-error the port module is not exported
import('@accesskit/dlp-secretlint/dist/port.js');
// @ts-expect-error the package has no root entry
import('@accesskit/dlp-detectors');
// @ts-expect-error the internal modules are not exported
import('@accesskit/dlp-detectors/dist/fold.js');
// @ts-expect-error the internal modules are not exported
import('@accesskit/dlp/dist/scan.js');
// @ts-expect-error the internal modules are not exported
import('@accesskit/audit/dist/retraced.js');
// @ts-expect-error the internal modules are not exported
import('@accesskit/enforcement/dist/common.js');
// @ts-expect-error the internal modules are not exported
import('@accesskit/core/dist/authorize.js');
// @ts-expect-error the internal modules are not exported
import('@accesskit/provider-casl/dist/provider.js');
// @ts-expect-error the internal modules are not exported
import('@accesskit/protector-json/dist/project.js');

// @ts-expect-error semanticsVersion is a literal
compilePolicy(policy, { id: 'p', revision: 1, digest: 'd', semanticsVersion: 'strict/2' }, catalog, { id: 'c', revision: 1, digest: 'd' }, provider);

// I1-02 (ADR-038): the plan is a closed union; only an ok plan has groups, and they are read-only.
export function groupsOf(compiled: CompiledPolicy, principal: PrincipalSnapshot): number {
  const plan: QueryPlan = planAccess(compiled, principal, 'Ticket', 'read', principal.accessEpoch);
  if (plan.status !== 'ok') return plan.reasonCode.length;
  // @ts-expect-error the groups are read-only
  plan.anyGrant.push([]);
  return plan.anyGrant.length + plan.noDeny.length;
}

// V2-14: the definition-only package retains the author's TypeBox type.
import { Type, type Static } from '@sinclair/typebox';
import { akField, defineResourceContract, stripAkMeta } from '@accesskit/contract';
// @ts-expect-error Authentication is outside the definition surface.
import { JwtContextFactory } from '@accesskit/contract';
const sample = defineResourceContract({
  name: 'Example', version: '1', tenantColumn: 'tenant_id', versionColumn: 'version',
  fieldMappings: [{ id: 'label', path: 'label', column: 'label' }],
  readSchema: Type.Object({ label: akField(Type.String(), { sensitivity: 'PUBLIC' }) }),
});
compileProtectionProfile({} as CompiledPolicy, { profileId: 'contacts', revision: 1, resourceType: 'Example', action: 'read', rules: [] },
  { structured: { version: '1', contract: sample.readProtection } });
const dto: Static<typeof sample.readSchema> = { label: 'text' };
const jsonSchema: Record<string, unknown> = stripAkMeta(sample.readSchema);
// @ts-expect-error Classification is mandatory.
akField(Type.String(), { writable: true });
// @ts-expect-error The scalar type is preserved.
const invalidDto: Static<typeof sample.readSchema> = { label: true };
void [dto, jsonSchema, invalidDto, JwtContextFactory];

// V2-16: the installed public declaration must not expose the intermediate capability.
// @ts-expect-error - the draft is internal to protector-json.
import type { ReadDraft } from '@accesskit/protector-json';
// @ts-expect-error - no public operation can seal a draft.
import { sealDraft } from '@accesskit/protector-json';
// @ts-expect-error - no public operation can return a draft.
import { draftRead } from '@accesskit/protector-json';
