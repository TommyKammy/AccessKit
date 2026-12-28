# V2-11　Developer Previewの公開API仕様

[ADR-066](../../adr/ADR-066-public-api.md)の付属資料。2026-12-21にPOが提案どおり採択した。対象は[ADR-065](../../adr/ADR-065-unified-architecture.md)の統合製品。以下は利用者が直接importする名前を定めるものであり、npmで導入可能な版を示すものではない。

初めて組み込むときは[APIガイド](../../api/README.md)、クライアントからの利用には[Ticket HTTP API](../../api/ticket.md)を参照してください。

## 1. 最小の組込み

[Quickstart](../../quickstart.md)は契約、認可、応答の保護を手元で確認する例です。HTTPの組込みには次の参照ホストを使用します。

[V2-20の利用側試験](../../../test/consumer/ticket.mjs)では、製品のtarballで契約を生成し、[参照ホスト](../../../examples/reference-host/README.md)を起動する。PostgreSQLを使う場合は4操作と配送まで実行する。[V2-21のProject](../v2-21/project.md)でも同じ配布物を使い、旧分類で確定した操作を新分類で再送する。

[利用側のTypeScript例](../../../test/consumer/ticket-http.ts)は `@accesskit-js/core` の主体型、`@accesskit-js/gateway` の認証とHTTP、`@accesskit-js/gateway/facade` の経路だけに依存する。Gatewayのpeerのうち `core`, `enforcement`, `protector-json` は本体のみなら任意で、Facadeを使うホストは3つとも導入する。ホストが実装する `TicketHost` と `ticketGateway` はこの例のローカル定義である。ホストは `ticketGateway(host).fetch(request)` の返す `Response` をそのまま送る。送信前の再直列化、独自の許可判定による差替え、同じ操作の別経路への転送を行わない。

```ts
const gateway = createGateway<PrincipalSnapshot>({
  authenticate: createBearerAuthenticator(host.identity),
  monotonicNow: host.monotonicNow,
  routes: [
    readRoute({ path: '/v1/tickets/:id', prepare: host.detail }),
    listRoute({ path: '/v1/tickets', statuses: ['open', 'resolved', 'closed'], prepare: host.list }),
    writeRoute({ path: '/v1/tickets/:id', prepare: host.write }),
    receiptRoute({ path: '/v1/operations/:id', prepare: host.receipt }),
    receiptRoute({ path: '/v1/operations', operationIdInQuery: true, prepare: host.receipt }),
  ],
})
```

`createGateway<P>(options: GatewayOptions<P>): Gateway` はFacadeが作った `GatewayRoute<P>` を受け取る。`P` は認証済みのホスト文脈で、例は `PrincipalSnapshot` を使用する。ホストが所属やscopeを別に持つ場合も、判定には対応する凍結済みの同一主体を使う。`Gateway.fetch(request: Request): Promise<Response>` がHTTP境界となる。

## 2. 現行パッケージから選ぶ入口

左列の前に `@accesskit-js/` を付けて名前付きimportを使う。型は `import type` で参照する。表には直接使う関数と主な型を挙げた。引数・戻り値に現れる補助型と判別値も契約に含む。表にない名前の直接importは初回の推奨範囲外とする。その他の定数、低水準の補助関数、メタデータ用の `package.json` は利用例の前提にしない。現行の全exportを保証したり、この採択で削除したりはしない。

| パッケージとサブパス | 関数 | 主な型 | 使う場面 |
|---|---|---|---|
| `gateway` | `createGateway`, `createBearerAuthenticator` | `Gateway`, `GatewayOptions`, `GatewayRoute`, `BearerOptions`, `VerifiedIdentity`, `AuthResult`, `GatewayLimits`, `GatewayMetricsPort` | HTTPの入口。ルートの自作、任意のbytesの登録は対象外 |
| `gateway/facade` | `readRoute`, `listRoute`, `writeRoute`, `receiptRoute`, `upstreamLoad`, `fixedRoute` | `ReadRouteOptions`, `ReadRequest`, `ReadSetup`, `ListRouteOptions`, `ListQuery`, `ListSetup`, `ListSelection`, `WriteRouteOptions`, `WriteRequest`, `WriteSetup`, `WriteCommit`, `PriorOperation`, `ReceiptRouteOptions`, `UpstreamLoadOptions`, `FixedRouteOptions` | 先頭4つがTicket用。固定応答・登録済み上流の取得は別用途 |
| `identity-jose` | `compileTokenProfiles`, `createKeySet`, `verifyAccessToken` | `TokenProfileDefinition`, `TokenProfiles`, `KeySet`, `VerifyOptions`, `VerifyResult` | ホストが指定した発行元、宛先、用途、鍵で検証 |
| `identity-jose/jwks` | `createJwksVerifier` | `JwksVerifierOptions`, `JwksVerifier` | ホストが鍵取得を構成する場合 |
| `core` | `compilePolicy`, `authorize`, `planAccess`, `describeAction` | `PolicyDefinition`, `PolicyRef`, `CatalogDefinition`, `CatalogRef`, `RuleMatchProvider`, `CompileResult`, `CompiledPolicy`, `PrincipalSnapshot`, `ResourceSnapshot`, `AuthorizationRequest`, `AuthorizationDecision`, `QueryPlan`, `ActionDescription` | 起動時の照合、実体の判定、一覧計画 |
| `provider-casl` | `createCaslProvider` | — | `core` のproviderを注入 |
| `protector-json` | `compileProtectionProfile`, `protectedSchemaOf`, `outputSchemaOf`, `writeSchemaOf`, `validateWrite`, `projectRead`, `protectRead` | `JsonProtectionProfile`, `ProtectionOptions`, `CompileProtectionResult`, `CompiledProtection`, `WriteValidationResult`, `ProjectionResult`, `ProtectionResult`, `ProtectedResponse` | 保護設定と個別処理。単独の投影や保護だけでTicketを送信しない |
| `dlp` | `compileDlpProfile`, `createScanner` | `DlpProfileDocument`, `DlpProfileResult`, `CompiledDlpProfile`, `RegisteredDetector`, `DetectorPort`, `DetectionResult`, `DlpScanner`, `DlpScanResult` | 検査器の登録と必須検査 |
| `dlp-detectors/email` | `emailDetector` | — | メール検査 |
| `dlp-detectors/phone` | `phoneDetector` | — | 電話番号検査 |
| `dlp-secretlint` | `secretlintDetector` | — | 資格情報の検査 |
| `enforcement` | `enforceRead`, `enforceWrite`, `listPresenterOf` | `ReadPlan`, `ReadEnforcement`, `WritePlan`, `WriteCommand`, `PrepareResponse`, `PreparedResponse`, `WriteEnforcement`, `ListPresenterPlan`, `ReadPresenter`, `LoadedResource`, `CallContext`, `FinalCheckContext`, `FinalCheckVerdict`, `MetricsPort` | ホストの取引内の再読取、独立した強制処理。Facadeと同じ更新を再実行しない |
| `plan-kysely` | `checkMapping`, `checkRls`, `withAuthzContext`, `attributesOf`, `whereOf`, `pageOf` | `PlanMapping`, `MappedAttribute`, `PageSpec`, `PageFilter`, `Unsupported` | 設定照合、取引、絞込みとページ取得 |
| `plan-kysely/list` | `checkListResource`, `listPage` | `ListResource`, `PrincipalSource`, `ListRequest`, `ListPage`, `ListPresenter` | Ticketは設定照合のみ。独立ページ制御は第4節 |
| `plan-kysely/cursor` | `checkCursorTable`, `findCursor`, `refusalBeforePlan`, `refusalAfterPlan`, `issueCursor`, `forgetCursor`, `sweepExpired`, `cursorTableStatements` | `CursorTable`, `CursorRecord`, `FoundCursor`, `CursorRefusal` | 継続位置の照合・発行・失効と表管理 |
| `audit` | `validateAuditEvent` | `AuditEvent`, `AuditEventValidation`, `AuditSink`, `AuditDeliveryResult` | イベントと送信先の契約 |
| `audit-kysely` | `checkOutboxTable`, `enqueueAuditEvent`, `deliverOnce`, `claimNext`, `markDelivered`, `markRetry`, `markDead`, `release`, `outboxTableStatements`, `outboxGrantStatements` | `OutboxTable`, `OutboxCheck`, `DeliveryOptions`, `Delivery`, `DeliveryResult`, `ClaimedEvent` | 取引内の記録と独立した配送処理 |
| `gateway/json` | `parseStrictJson`, `withinJsonLimits` | `JsonLimits`, `JsonResult`, `JsonValue` | ホスト境界での入力検査 |
| `gateway/upstream` | `createUpstream` | `UpstreamOptions`, `UpstreamEndpoint`, `Upstream`, `UpstreamResult` | 登録した上流の取得。Ticketの必須依存にはしない |

### 定義専用パッケージ（V2-14）

[ルートの定義用パッケージ](../v2-14/contract.md)に `@accesskit-js/contract` の以下の入口を実装した。TypeBox型は生成側でだけ使う。旧workspaceの型とは互換を約束しない。

| 入口 | 入力・出力と失敗時の扱い |
|---|---|
| `akField<T extends TSchema>(schema: T, meta: AkFieldMeta): TWithAkMeta<T>` | `sensitivity: SensitivityLevel` は必須。`PUBLIC`、`INTERNAL`、`PII`、`RESTRICTED` を区別し、自由記述、マスク、変更可否を末端で宣言 |
| `defineResourceContract<T extends TObject>(definition: ResourceContractDefinition<T>): CompiledResourceContract<T>` | `name`, `version`, `readSchema`, `tenantColumn`, `versionColumn`, `fieldMappings` を受け、分類索引、投影・書込上限、catalog項目、内部検証用と公開用のSchemaを生成。未分類、未知・重複対応、予約キー衝突、深さ2＋配列の上限超過では生成エラーにして起動を止める |
| `stripAkMeta<T extends TSchema>(schema: T): Record<string, unknown>` | 公開用のコピーから `x-ak` を再帰除去。非公開項目はコピーの元に含めない。分類情報の除去だけで開示許可を作らない |

`CompiledResourceContract<T>.readSchema` は検証用に変換したTypeBoxの型を返す。`Static<typeof contract.readSchema>` でDTOを取得できる。`Type.String` のオプションは入力の型から判別できないため、生成後の文字列ノードは `TString` または `TIntersect<[TString, TRegExp]>`。`.type` を常に `'string'` と仮定していたコードは、項目型の取得に `contract.index[path].type` を使う。検証ノード自体を見る場合は `@sinclair/typebox` の `Kind` で `node[Kind]` を判別する。`pattern`、`minLength`、`maxLength`、`allOf` は判別前に存在を仮定できない。公開する文字列制約は `publicSchemas` から取得する。[派生Schemaの扱い](../v2-14/contract.md)も参照。

汎用関数の引数を `Static<T>`、戻り値を `Static<typeof c.readSchema>` とすると、TypeScriptは任意の `T` に対して両者が一致することを証明できず、`return dto` でTS2322になる。コンパイル済み契約を扱う関数では、引数と戻り値のDTO型を同じ `readSchema` から取得する。[配布物の型試験](../../../test/consumer/app.ts)では、文字列項目に数値を渡すと型エラーになることも確認する。

```ts
import type { CompiledResourceContract } from '@accesskit-js/contract';
import type { Static, TObject } from '@sinclair/typebox';

function asRead<T extends TObject>(
  c: CompiledResourceContract<T>, dto: Static<typeof c.readSchema>,
): Static<typeof c.readSchema> {
  return dto;
}
```

この例は型の移行だけを示す。受け取った値の検証、認可、保護は各処理で行う。

生成物を実行側へデータとして渡す。Ticketの更新前提は文字列、一覧終端は `nextCursor` 省略とする。旧版の整数用 `patchRequiredFields`、終端のnull、チャネル別の代理設定、`JwtContextFactory` は移植しない。`@accesskit-js/dlp-presidio` は個別承認を条件とする別案で、D3の審査まで公開関数を確定しない。未配布でも必須検査の免除にはならない。

## 3. 起動から要求処理まで

- **起動**　`compilePolicy(policy, policyRef, catalog, catalogRef, createCaslProvider())` は `CompileResult` を返す。`status: 'ok'` の `compiled` を `compileProtectionProfile(compiled, profile, options?)` に渡す。`compileDlpProfile(document)` と併せて `error` は受付停止。`createScanner(profile, detectors, options?)` の版不一致やGatewayの経路不備など、構成時の例外も起動失敗として扱う。入力文書のバイト上限やDBとの対応はホストが別に検査する。
- **本人確認**　`createBearerAuthenticator<P>({ verify, now, resolve })` に検証器と壁時計を渡す。`verifyAccessToken(token, options)` または `createJwksVerifier(options).verify(token, now, signal)` の `verified` から `profileId, issuer, subject` だけを `resolve(identity, signal)` に渡す。ホストは本人、テナント、現在の有効性・所属・権限版を確認し、`authenticated`、`rejected`、`unavailable` を返す。資格情報のroleや要求のchannel指定で権限を補わない。Ticketではhumanのagent、操作に必要なscopeと担当を確認する。`resolve` にclaimsは渡らないため、[参照ホスト](../../../examples/reference-host/src/ticket-detail/host.mjs)のようにホストの `verify` 内で署名検証後に代理入力（`act`）、HTTP対象外、失効済みの資格を拒否する。資格の期限と失効確認に必要な参照は要求に束縛し、ログに残さない。
- **判定**　`authorize(compiled, request)` は `outcome` が `allow` の項目だけを候補にする。`deny` と `error` を記録上区別し、どちらも開示・変更しない。`planAccess(compiled, principal, subjectType, action, expectedAccessEpoch)` は `status` が `ok` の計画だけを適用する。`deny`、`error`、SQL変換不能の場合に無条件検索に切り替えない。
- **強制**　`enforceRead(plan: ReadPlan): Promise<ReadEnforcement>` は `deliver` または `refused`。`enforceWrite(plan: WritePlan): Promise<WriteEnforcement>` は `refused`, `rejected`, `commit_unknown`, `committed` を区別する。`committed` でも `response` がない場合がある。更新後の開示可否を業務更新の成否と混同しない。
- **再試行の記録**　`staleRetry` は古い判定に対する再試行枠の使用を示す。本人の再取得を行う場合は、資格なしを含めて再取得が完了した時点で記録する。再取得自体の例外・中断では記録しない。読取の最終照合で再取得関数がない場合は、同じ本人で再読込に進む時点で記録する。再試行後の許可や配送の成功は表さない。

## 4. Ticketホストの実装契約

詳細・一覧・更新・受領証の `prepare` は `principal, signal, correlationId` と `deadlineExpired` を受け取る。`GatewayOptions.monotonicNow` や期限確認が汎用型で任意でも、Ticketでは認証前から同じ単調時計の期限を使う。再判定で延長しない。詳細・一覧・更新のSetupには `compiled, protection, principal, expectedAccessEpoch` を渡し、必要なDLPと監査が欠けたら要求を通さない。以下の戻り値は同期・非同期のどちらでもよい。

| 操作 | ホストが受け取る引数と返すもの | 確定前の責任 |
|---|---|---|
| 詳細 | `readRoute({ path, prepare })` の `prepare(request: ReadRequest<P>)` に `id`。`ReadSetup` または `undefined` | `load` で対象を取得し、`finalCheck` で所属・権限版・行版・期限を照合。[詳細の決定監査](../v2-05/ticket-contract.md)を1件記録。許可の取消を確認したときは別取引で失敗を記録。`recordRefusal` などの必須記録を通知専用の `settled` に任せない |
| 一覧 | `listRoute({ path, statuses, prepare })` の `prepare(request, query: ListQuery)` に `limit, status?, cursor?`。`ListSetup` | `select(plan)` で認可条件とfilterをLIMIT前に適用し、ID昇順で最大 `limit + 1` 件を返す。`checkItem(row)` は返す各行の追加検査。`finish(status)` で先読みを含めて失効と行版を再確認し、cursor発行前と確定直前に期限を確認。成功時だけ続きと監査を同じ取引で確定 |
| 更新 | `writeRoute({ path, prepare })` の `prepare(request: WriteRequest<P>)` に `id, operationId, expectedVersion, patch, attempt`（1または2）。`WriteSetup` または `undefined` | `action, inputDlp, load, prior, visible, commit, finalCheck` を用意。拒否理由の開示には任意の `confirm(context: FinalCheckContext)` を使う。`prior()` とロック下で同一操作を照合。`commit(command, context, prepareResponse)` は `WriteCommit` を返す。変更前に再認可・版照合、更新後に再読取・保護を行い、業務行・受領証・成功outboxを同時確定。項目拒否では業務行を変えずdeny監査を確定 |
| 受領証 | `receiptRoute({ path, operationIdInQuery?, prepare })` の `prepare` は `principal, operationId, signal, correlationId, deadlineExpired`。`{ lookup, visible }` を返す | `lookup()` はテナントと主体で限定した受領証または `undefined`。`visible()` で現在の所属を再確認。パス形式と固定パスのクエリ形式で同じ処理を使う。クエリは `encodeURIComponent` で符号化し一度だけ復号 |

[V2-18の取引内準備](../v2-18/enforcement.md)では、更新後に再取得した行で `await prepareResponse(after)` を一度実行する。拒否や必須検査の失敗は取り消す。確定成功時の `WriteCommit` は `after` と `prepared` に元の行と成功判定をそれぞれそのまま渡す。応答は確定後の開示確認を経て初めて渡す。

詳細・更新で `prepare` が `undefined` なら404。更新の必須の `visible()` は確定受領証・操作競合を今も開示できるかを確認する。受領証は確定時・再送・単独照会とも `operationId, purpose, status, resourceType, resourceId, resourceVersion, committedAt` の文字列7項目に限り、要求と同じ操作IDと `committed` を要求する。

更新の `confirm` は対象行・版・権限の判定が今も有効かを確認する。入力検査の拒否、版競合、内容不正は確認できた場合だけ400・409または検査障害503を返す。未指定なら直ちに404。確認できず再判定できる場合も全体で2回までとし、入力DLPの拒否は再判定しない。要求自体の中断・期限切れは再照会せず503を優先する。

一覧の `finish` は200・400・403・503を受け取り、失敗を成功に変更しない。検査に失敗したページの部分返却は禁止。独立して `listPage(db, resource, principals, request)` を選ぶ場合は `listPresenterOf(plan)` と組み合わせ、同じページに `listRoute` を適用しない。

Gatewayに登録する `GatewayRoute` はFacadeの生成関数が返した値をそのまま渡す。手書きやスプレッドで複製した経路は型検査でも拒否する。従来どおり実行時には登録された同一オブジェクトであることを確認する。

独立APIの `listPage` は、継続の有無を決める先読み1行も実体判定と行版・フィルターの再確認に含める。計画と実体の不一致はページ全体を拒否する。行の変更時は一度だけ再試行し、再度変われば続きも返さない。先読み行はpresenterと出力DLPに渡さず、cursorの位置は返却した最後の行とする。

ホストはDB接続、RLS、トランザクションとロック、業務制約、配送の再試行と未配送の監視を担当する。`enqueueAuditEvent(tx, event)` は同じ取引の中で呼ぶ。挿入件数が不明または1件以外なら例外となる。[ホストは例外を取引の外まで伝え、業務更新も取り消す](../v2-19/db-and-audit.md)。決定監査と成功イベントの配送を区別し、受信側で重複を除く。例外・中断時も取引と接続を解放する。必須検査器の未設定・異常・時間切れで原文を返さない。Presidioは検証済みの英語の範囲に限り、追加検査が必須なら既定300ms。日本語・混在文は保留する。[V2-17の検証用アダプター](../v2-17/dlp.md)は配布対象外。検査を要する経路で代替許可を設けない。

## 5. 成功と失敗の外部契約

詳細は `id, title, status` の上限と引用符付きETag。一覧は `items` と続きがあるときだけ `nextCursor`。既定20件、1〜50件、空は200。PATCHは文字列の `operationId, expectedVersion` と空でない `patch` に限定し、変更対象は `title, status` だけとする。未知キーは拒否する。確定後は開示可能な `receipt` と、現在も開示できるときだけ `item` とETagを返す。受領証照会は `receipt` だけを返す。7項目の定義と再送条件は[Ticket統合契約](../v2-05/ticket-contract.md)に従う。

全応答を `no-store` とし、エラー本文は `{ code, correlationId }` に限定する。内部理由、例外、原文、token、主体・資源IDは含めない。実装用の判別値をそのままHTTPコードに変換しない。

| HTTP | 公開コード | 条件と回復 |
|---|---|---|
| 400 | `bad_request`, `invalid_cursor` | 入力不正、確認済みの変更拒否、無効な継続位置。cursorは一覧権限を確認してから判定する |
| 401 | `unauthenticated` | 資格なし・無効・期限切れ |
| 403 | `forbidden` | 一覧または要求したfilterを使う権限がない |
| 404 | `not_found` | 不存在、行の拒否、受領証の開示不可。ETagを返さない |
| 409 | `operation_conflict`, `version_conflict` | 開示権を確認した上で、同一操作IDの内容違いと期待版の不一致を区別 |
| 405・413・414・415 | `method_not_allowed`, `payload_too_large`, `uri_too_long`, `unsupported_media_type` | 順にメソッド、本文長、URI長、メディア型の違反 |
| 500 | `internal_error` | ホスト契約違反等の内部エラー。詳細は公開しない |
| 503 | `unavailable` | 必須サービス・監査の失敗、期限超過、確定結果不明。COMMIT前の失敗は取消。開始後は受領証照会か同じ操作ID・同じ内容の再送で照合 |

## 6. 利用側から除外するもの

[ADR-071](../../adr/ADR-071-preview-export-boundaries.md)で `@accesskit-js/dlp-detectors/offsets` と `@accesskit-js/audit/retraced` を配布から除外した。Secretlintの範囲検査は内部で行う。Retracedは試験専用で、実結合の判断は[ADR-048](../../adr/ADR-048-retraced-real-integration.md)で保留する。13単位・20入口の実行時exportと型の全件は[配布検査用の一覧](../../../test/consumer/public-surface.json)で照合する。

`markRoute`, `isMarked`, `takeSealedLength`、`draftRead`, `sealDraft`, `ReadDraft` と下書き関連型、検査器内部の位置換算を直接使わせない。`src/`・`dist/` への直接参照、テスト専用の封印関数、合成fixture・DDL、旧workspaceへの参照も含めない。MCPと代理実行は初回対象外。[V2-11時点の検証範囲](../../measurements/V2-11-public-api.md)に続き、[V2-16](../../measurements/V2-16-protection.md)で下書きと封印操作を公開入口から除外した。[ADR-070](../../adr/ADR-070-private-route-registration.md)でGatewayの経路登録と送信長管理も内部に移した。旧 `@accesskit-js/facade` と `@accesskit-js/gateway/route` は使えない。

[構造化読取](../v2-16/protection.md)は `compileProtectionProfile` の第3引数で `structured: { version, contract: resource.readProtection }` を指定する。開示する自由記述の必須検査がない場合は封印しない。

`protectRead(protection, decision, source)` は従来の同期処理。第4引数に信頼設定で選んだ検査処理を与える場合は `Promise<ProtectionResult>` を返す。検査処理には投影・保護設定を適用した文字列の項目名と値を渡す。構造化読取では追加の第2引数 `requiresDetector?: boolean` で、実際に開示する自由記述の有無を渡す。引数が1つだけの既存の検査処理はそのまま使える。`false` でもprofileで必須とした検査器は省略できない。戻り値は固定マスク、項目ごとの置換範囲、検査器の版、検出件数に限定する。検査失敗時に同期処理を呼び直さない。必須検査、期限、最終確認を伴うHTTP応答は引き続き強制経路で扱う。

### 既存の検査関数を渡す場合

`async function inspect(fields, locale = 'en')` のように別用途の第2引数がある関数は、次のように1引数の関数で包む。直接渡すとTypeScriptのstrict設定では型が一致せず、JavaScriptでは構造化読取の真偽値が `locale` に入り既定値が使われない。

```ts
const result = await protectRead(protection, decision, source, fields => inspect(fields));
```

この例では `locale` に既定値が使われる。検査の要否は引き続き開示対象と信頼済みの設定に従う。[配布物の型試験](../../../test/consumer/app.ts)で直接指定とラッパーの両方を確認する。
