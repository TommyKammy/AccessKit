# 11 | 公開契約 v0.1.1（実装前の候補）

この章は実際のnpm APIではない。契約の意味を定めるための型例。G0で名前・引数を調整してよいが、拒否優先、scope、snapshot、エラー時の閉鎖性、§1.2の判定優先順位は変更しない（変更はADRとsemanticsVersion変更）。DOM、Node、HTTP、CASLの内部型をpure coreへ露出しない。不変条件の一覧は docs/12_Security_Invariants.md。

## 1. 型とport

```ts
export type Scalar = string | boolean | number; // 数値はfinite safe integerのみ
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type PrincipalKind = 'human' | 'service';
export type Condition =
  | { field: string; op: 'eq'; value: Scalar }
  | { field: string; op: 'in'; values: readonly Scalar[] }
  | { field: string; op: 'eqPrincipalId' };
export interface Rule {
  id: string;
  principalKinds: readonly PrincipalKind[]; // ADR-014。空不可
  roles: readonly string[];                 // denyでは[]=全role、grantでは空不可
  action: string;
  subjectType: string;
  conditions: readonly Condition[];
}
export interface Grant extends Rule { fields: readonly string[] }
export interface PolicyDefinition {
  schemaVersion: 1;
  semanticsVersion: 'strict/1';
  id: string;
  tenantId: string;
  revision: number;
  mandatoryDenies: readonly Rule[];
  grants: readonly Grant[];
}

// ADR-012: ホストの登録表。管理者設定として固定し、policyと同様にrevision/digestで参照する。
export type AttributeType = 'string' | 'boolean' | 'integer';
export interface CatalogDefinition {
  catalogVersion: 1; id: string; revision: number;
  roles: readonly { id: string }[];
  resourceTypes: readonly {
    type: string;
    attributes: readonly { name: string; type: AttributeType }[]; // 条件に使える属性
    fields: readonly { name: string; type: AttributeType }[];     // 開示/入力DTOの項目
    hardProhibitedFields: readonly string[];
    actions: readonly { id: string; direction: 'read' | 'write'; fields: readonly string[] }[];
  }[];
}
export interface PolicyRef { id: string; revision: number; digest: string; semanticsVersion: 'strict/1' }
export interface CatalogRef { id: string; revision: number; digest: string }

// ADR-015: compileとevaluateを分離する。
export interface CompiledPolicy {
  readonly policyRef: PolicyRef;
  readonly catalogRef: CatalogRef;
  readonly tenantId: string;
  readonly providerVersion: string;
  // 内部表現は非公開。不変（freeze）で、同一プロセス内の共有を前提に作る。
}
export type CompileResult =
  | { status: 'ok'; compiled: CompiledPolicy }
  | { status: 'error'; reasonCode: 'INVALID_POLICY' | 'UNSUPPORTED' | 'LIMIT_EXCEEDED'; stage: 'schema' | 'semantic' | 'provider' };
// policy/catalogは信頼済み管理設定から読み込み、digestはホストが計算・照合済みのものを渡す。
export declare function compilePolicy(
  policy: PolicyDefinition, policyRef: PolicyRef,
  catalog: CatalogDefinition, catalogRef: CatalogRef,
  provider: RuleMatchProvider,
): CompileResult;

export interface PrincipalSnapshot {
  id: string;           // ADR-014: ホスト内で種別横断に一意（human/serviceで同じ値を使わない）
  kind: PrincipalKind;
  tenantId: string;
  active: boolean; membershipActive: boolean;
  roles: readonly string[];
  accessEpoch: string;  // ADR-016: ホストが合成したopaque値（tenant policy epoch + principal epoch）
}
export interface ResourceSnapshot {
  type: string; id: string; tenantId: string; version: string;
  attributes: Readonly<Record<string, Scalar>>; // catalog登録キーのみ。欠落は可、未登録キー・型違反は不可
}
export interface AuthorizationRequest {
  principal: PrincipalSnapshot; resource: ResourceSnapshot; action: string;
  expectedAccessEpoch: string; // hostが現在有効と確認したepoch
}
export declare function authorize(compiled: CompiledPolicy, request: AuthorizationRequest): AuthorizationDecision;

export type AuthorizationDecision =
  | { outcome: 'allow'; fields: readonly string[]; evidence: DecisionEvidence }
  | { outcome: 'deny' | 'error'; reasonCode: ReasonCode; evidence: DecisionEvidence };
export type ReasonCode = 'TENANT_MISMATCH' | 'INACTIVE' | 'STALE_CONTEXT' |
  'MANDATORY_DENY' | 'NO_GRANT' | 'INVALID_INPUT' | 'INVALID_POLICY' |
  'UNSUPPORTED' | 'PROVIDER_ERROR' | 'LIMIT_EXCEEDED';
export interface DecisionEvidence {
  policyRef: PolicyRef; catalogRef: CatalogRef; providerVersion: string;
  tenantId: string; principalId: string; principalKind: PrincipalKind;
  resourceType: string; resourceId: string;
  action: string; accessEpoch: string; resourceVersion: string;
  outcome: 'allow' | 'deny' | 'error'; reasonCode?: ReasonCode;
  matchedRuleIds: readonly string[]; // 内部限定、最大数制限
  ignoredRoleCount: number;          // 主体の未登録role数（名前は記録しない）
}
// 不正な入力でidentity/policy refを検証できない場合、上記の完全なevidenceを捏造しない。
// 公開入口は安全なcorrelation IDと最小error evidenceを別途返す契約にする。

export interface RuleMatchProvider {
  readonly version: string;
  // compile時に、検証済みのruleを上流の公開API表現へ変換する（失敗はUNSUPPORTED）。
  prepare(rules: readonly Rule[]): { status: 'ok'; handle: unknown } | { status: 'error'; code: 'unsupported' | 'provider_error' };
  // 検証済みの候補だけを渡す。通常allow、mandatory denyは別々のhandle/集合で照会する。
  matchRules(handle: unknown, candidateRuleIds: readonly string[], request: AuthorizationRequest):
    { status: 'ok'; matchedRuleIds: readonly string[] } |
    { status: 'error'; code: 'unsupported' | 'invalid' | 'provider_error' };
}
```

v1の同期認可APIは外部I/Oを持たない。PIP取得、認証、DLP外部呼出しは別async orchestrator。providerの戻り値も検証（IDは候補内だけ、重複・不明IDはerror）。`PolicyRef.digest`／`CatalogRef.digest`の計算・照合はホストが公開時とload時に実施し、評価器は一致済みrefを使用する。`CompiledPolicy`はpolicy digest・catalog digest・provider versionの組をキーに上限付きでキャッシュしてよい（判定結果のキャッシュではない。03 §3）。評価器自体は時刻・乱数を生成しない。外部向けdecisionId/correlationIdはホストで発行。

### 1.1 入力の扱い（ADR-013）

| 入力 | 扱い | 理由 |
|---|---|---|
| policyの未登録role/type/action/field/属性 | compile error `INVALID_POLICY` | 誤記で権限が無効化・拡大したことに気付けないため |
| 主体の未登録role | 無視し `ignoredRoleCount` に件数を記録 | ruleは登録済みroleしか参照できないため、無視しても権限は増えず強制denyも弱まらない。IdP側のrole追加で全認可がerrorになる事故を避ける |
| 未登録action / resource type | `error / INVALID_INPUT` | 呼出し側の契約違反 |
| resource attributesの未登録キー | `error / INVALID_INPUT` | ホストはcatalogからsnapshotを作るため、未登録キーはsnapshot生成の不整合 |
| 登録済み属性の型違反（存在する値） | 適用候補か否かにかかわらず `error / INVALID_INPUT` | snapshot不整合を早期に検出 |
| 登録済み属性の欠落 | 適用候補の条件が参照する場合のみ `error / INVALID_INPUT` | 無関係なrole/actionの属性を要求しない（03 §2） |

### 1.2 評価順序と判定優先順位（正規）

上から順に評価し、最初に該当した行の結果を返す。fixtures/authorization-cases.json のF25〜F29が優先順位の期待値。

| 順位 | 検査 | outcome | reasonCode |
|---:|---|---|---|
| 1 | 入力の形・上限（requestの型、kind、ID形式、byte/件数上限） | error | `INVALID_INPUT` / `LIMIT_EXCEEDED` |
| 2 | compiled policyの整合（semanticsVersion未対応、provider不一致） | error | `UNSUPPORTED` / `INVALID_POLICY` |
| 3 | action・resource type未登録、attributesの未登録キー、登録済み属性の型違反 | error | `INVALID_INPUT` |
| 4 | `expectedAccessEpoch` ≠ `principal.accessEpoch` | deny | `STALE_CONTEXT` |
| 5 | policy / principal / resource のtenant不一致 | deny | `TENANT_MISMATCH` |
| 6 | `active=false` または `membershipActive=false` | deny | `INACTIVE` |
| 7 | 適用候補（kind・登録済みrole・action・typeで抽出したdenyとgrantの両方）の条件属性欠落 | error | `INVALID_INPUT` |
| 8 | 候補mandatory denyの一致 | deny | `MANDATORY_DENY` |
| 9 | 候補grantの一致なし | deny | `NO_GRANT` |
| 10 | 一致grantのfields和集合 ∩ action.fields − hardProhibitedFields | allow | — |
| — | 8〜9でproviderが例外・不正戻り値・unsupported | error | `PROVIDER_ERROR` / `UNSUPPORTED` |

- STALE_CONTEXTをtenant・activeより先に置くのは、古いsnapshotのactive/tenant値に基づく理由を返さず、ホストに新snapshotでの再評価を促すため。どの順位でもallowにはならない。
- `UNSUPPORTED`は「契約上は正しいが、この実装/Providerが扱えない」場合に限る。契約違反は`INVALID_*`。
- hostは操作前後のepoch/versionを検査する。allow decisionは実行権限の証明書ではない。

### 1.3 semantic validation（compilePolicy）

`policy.schema.json`と`catalog.schema.json`は形の検証だけ。次のsemantic validationも必須: rule ID一意（deny/grants横断）、登録済みrole/type/action/field/属性、条件値とcatalog属性型の一致、`eqPrincipalId`はstring属性のみ、`in`値の型一致・重複なし、grant fieldsがaction.fieldsに含まれhardProhibitedでないこと、合計256 rule、scalar文字列2,048 UTF-8 bytes（schemaのmaxLengthはcode point数のため別検査）、byte/node予算、危険なkey、未対応構造の拒否。catalog側も名前の一意性、action.fieldsとhardProhibitedFieldsがfields定義に含まれることを検査。Schemaで表現できない条件を黙認しない。部分成功（一部ruleのみ有効化）はしない。期待値は fixtures/policy-invalid-cases.json。

## 2. 取得計画

```ts
// 登録済み型とカラムへの論理計画。SQL文字列そのものではない。
export type QueryPlan =
  | { status: 'deny' | 'unsupported' | 'error'; reason: string }
  | { status: 'ok'; tenantId: string; subjectType: string;
      anyGrant: readonly (readonly Condition[])[];
      noDeny: readonly (readonly Condition[])[];
      accessEpoch: string; policyRef: PolicyRef; catalogRef: CatalogRef; principalId: string };
export declare function planAccess(compiled: CompiledPolicy, principal: PrincipalSnapshot, subjectType: string, action: string, expectedAccessEpoch: string): QueryPlan;
```

`anyGrant`は少なくとも一つのAND群が一致。`noDeny`はどのAND群も一致してはならない。空AND群はtrue、空grant集合はdeny。候補の抽出（kind・role・action・type）は§1.2と同じ。`eqPrincipalId`は計画生成時に実値へ束縛するかDB adapterで固定値に変換。SQL側のNULL・型・collationは単体評価の意味論と一致させる。I1で固定参照DBに限定。型・NULL制約を満たせないfieldのplanはunsupported。認可はLIMIT前。planを使用した事実だけで業務APIの最終認可を省略しない。行ごとの開示fieldsは単体`authorize`で決める。

## 3. Protection契約候補

```ts
export interface Finding {
  detectorId: string; detectorVersion: string; classification: string;
  start: number; end: number; // UTF-16 half-open
  score?: number;
}
export type DetectionResult = { status: 'ok'; findings: readonly Finding[] } |
  { status: 'error' | 'timeout' | 'unsupported'; code: string };
export interface DetectorPort {
  detect(text: string, context: Readonly<{ direction: 'input' | 'output'; profileId: string }>, signal: AbortSignal): Promise<DetectionResult>;
}
export interface ProtectedResponse {
  contentType: 'application/json' | 'text/plain';
  // 戻り値は防御コピー。内部bufferを外に公開しない。HTTP送信にそのまま使う。
  copyBytes(): Uint8Array;
  evidence: Readonly<ProtectionEvidence>;
}
export interface ProtectionEvidence {
  profileId: string; revision: number; outcome: 'allow' | 'redact';
  detectorVersions: readonly string[];
  findingCount: number;
}
export type ProtectionResult =
  | { status: 'protected'; response: ProtectedResponse }
  | { status: 'blocked' | 'error'; reasonCode: string };

// ADR-018: 運用指標port。原文・ID・属性値をラベルにしない。
export interface MetricsPort {
  increment(name: 'authz_decision' | 'provider_error' | 'stale_retry' | 'dlp_result' | 'protection_blocked',
            labels: Readonly<{ outcome?: string; reasonCode?: string; detectorId?: string; profileId?: string }>): void;
}
```

Detectorのportはpure coreではなくasync adapterのentry。検査対象と結果のbindingは呼出し側が保持し、Detectorが返した原文・属性・分類をそのまま証跡へ出さない。位置・scope・版・入力サイズを検証。ホスト外部公開は固定エラーとcorrelationIdだけ。`ProtectedResponse`はtrusted host code内の誤用防止であり、任意のホストコードによる改変を防ぐ暗号的保証ではない。`MetricsPort`の失敗は判定結果に影響させない（例外は握りつぶして別途記録）。tenant IDをラベルにするかはカーディナリティとホストの方針で決め、既定では付けない。

## 4. 参照ホストAPIと例

HTTPは例。実装はHono導入前のI0/I1ではNodeの最小loopback hostでも可。

| Method / path | request | 成功 | 拒否／失敗 |
|---|---|---|---|
| GET /v1/tickets/:id | verified session + scoped tenant route | 許可fieldのみのJSON | 404（存在と権限を区別しない） |
| GET /v1/tickets?cursor=... | scoped tenant, allow-listed filter | items, nextCursor（opaque） | 400/403、内部原因非公開 |
| PATCH /v1/tickets/:id | operationId, expectedVersion, patch | receipt + 再認可済みDTO | 409/403/404、重複キー異内容拒否 |
| GET /v1/operations/:id | 同じ主体/tenant/purpose | 認可済みreceipt | 404/403 |
| POST /v1/l1/answer | ITSM service + trusted ticket context | 検査済みanswer/citations案 | block/timeout、human handoff |

HTTP 401は認証不成立。403/404はhostの存在秘匿規約で選択、エラーに対象の存在・属性を含めない。レスポンスの外部契約は `code` と `correlationId` を基本。ログ用診断・内部decision traceをそのまま返さない。

### 合成ポリシーと受入データ

| ファイル | 内容 |
|---|---|
| fixtures/catalog.example.json | role employee/agent/admin/auditor/l1-responder、Ticketの属性 ownerId:string・restricted:boolean・status:string・priority:integer、出力 id/title/status/internalNote、update title/statusのみ |
| fixtures/policy.example.json | employeeは本人のTicketをread、agent/adminは全read＋title/status update（`internalNote`はagent/adminのreadのみ）、auditorはstatus∈{resolved,closed}かつpriority=1をread（in・integer eq）、service l1-responderはstatus=openのid/titleのみread（string eq）。mandatoryDeniesはhuman/serviceの全roleにrestricted=trueのread/updateを禁止 |
| fixtures/authorization-cases.json | F01〜F32。tenant mismatch、inactive、epoch mismatch、属性欠落・型違反、default deny、field差、service主体、未登録role/属性/type、§1.2の優先順位 |
| fixtures/policy-invalid-cases.json | P01〜P16。base policyへのJSON Patchでschema/semantic/byte上限違反を表す |

caseのresource属性は実際の表示内容を含まない。ホストが実データからtrusted snapshotを作ることも別試験。fixtureは仕様の例であり、実装に対する実行結果ではない。
