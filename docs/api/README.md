# AccessKit API ガイド

0.1.1 Developer Preview の API を説明します。AccessKit はホストアプリに組み込んで使います。ホストが検証した本人と最新の業務データを渡すと、AccessKit が行・項目の許可を判定し、返せる項目だけを保護します。

| 目的 | 読み始める場所 |
|---|---|
| 手元で動かす | [Quickstart](../quickstart.md)で連絡先のメールを部分マスクし、別テナントを拒否する |
| 自分のアプリに組み込む | [権限と項目を定義する](#権限と項目を定義する) → [HTTP API を登録する](#http-api-を登録する) → [取引と監査を実装する](#取引と監査を実装する) |
| クライアントから操作する | [Ticket の要求・応答例とエラー対応](ticket.md)で読取、一覧、更新、受領証照会を確認する |
| 保護の前提を確認する | [保護の限界・対応言語・障害時の動作](../security-guide.md)と[セキュリティ報告](../../SECURITY.md) |
| 必要なパッケージを選ぶ | [公開入口の一覧](#公開入口の一覧)と[依存・peerの対応表](../plan/rel-01/distribution.md) |

## 権限と項目を定義する

[連絡先の例](../../examples/quickstart/contact.ts)では、同じ行のメールと内部メモに異なる扱いを指定しています。自分の資源でも、次の順に定義してください。

1. **項目を分類する。** TypeBox の各末端を `akField` で囲み、`defineResourceContract` に読取Schema、テナント列、版の列、パスと項目ID・DB列の対応を渡します。読取は深さ2と配列までです。変更可能な項目だけに `writable: true`、自由記述には `freeText: true` を指定します。公開用Schemaには `stripAkMeta` を使い、分類や内部の列対応を含む生成物全体は渡しません。
2. **許可の上限を決める。** 契約から得た `catalogFields`、`readFields`、`writeFields` に、管理者が決めた役割、操作、条件属性を合わせます。読取と更新の権限は個別に定義します。分類や `writable` の指定だけでは許可されません。
3. **起動時に照合する。** `compilePolicy` にポリシー、参照情報、catalog、catalogの参照情報、`createCaslProvider()` を渡します。成功時の `compiled` で `compileProtectionProfile` を呼びます。構造化読取では第3引数に `{ structured: { version: contact.version, contract: contact.readProtection } }` を指定します。構成エラーや必須検査器の不足があれば受付を開始しません。
4. **実体を判定する。** `authorize` に主体、対象、操作、期待する権限版を渡します。`outcome: 'allow'` の場合に限り、許可項目を保護の対象にします。必須拒否を別の許可で覆せません。`deny` と `error` はどちらも開示・更新を止め、内部記録では区別します。

Quickstart は1プロセスで完結します。Ticket では[定義](../../examples/reference-host/config/ticket-contract.mjs)からビルド時に生成し、実行時は[生成結果とポリシーを照合](../../examples/reference-host/src/ticket-detail/store.mjs)します。項目の追加例は[別資源のProject](../plan/v2-21/project.md)も参照してください。

## 自由文を検査する

メール欄の `mask_email` は既知の項目に対する部分マスクです。自由文中のアドレスを探す場合は検査器を使います。[Quickstart](../quickstart.md)が作成した `consumer/` で `node scan.ts` を実行すると、次の例が `Contact [MASK]` と表示します。

```ts
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { emailDetector } from '@accesskit-js/dlp-detectors/email';

const email = emailDetector();
const config = compileDlpProfile({
  profileId: 'contact-output', revision: 1, direction: 'output',
  detectors: [{ id: email.id, version: email.version, required: true }],
  classifications: { 'contact.email': 'redact' },
  mask: '[MASK]',
});
if (config.status !== 'ok') throw new Error('INVALID_PROFILE');

const scanner = createScanner(config.profile, [email]);
const result = await scanner.scan('Contact alex@example.test', {
  signal: AbortSignal.timeout(2000),
});
if (result.status !== 'redact') throw new Error('EXPECTED_REDACTION');
console.log(result.text);
```

この例は合成メールを必ず検出することを確認するため、`redact` 以外で停止します。一般の `scan` は `allow`、`redact`、`blocked`、`aborted` を返します。前二者は結果の `text` を使い、後二者では原文を返しません。検査に成功しても行や項目への権限は増えません。

Ticket の自由文には、メール・電話・Secretlintと追加の必須検査を適用します。入力と出力では検出後の処理が異なります。書込入力を黙って置換せず、更新を拒否します。追加のPresidio連携は英語の合成例で検証した試験用です。日本語・混在文の自由文検査は初回の対応範囲外です。[検査の適用条件と期限](../plan/v2-17/dlp.md)を確認してください。

## HTTP API を登録する

[Ticket の配線例](../../test/consumer/ticket-http.ts)です。利用側が `TicketHost` を実装し、起動時に `ticketGateway(host)` を呼びます。リクエストを `gateway.fetch(request)` に渡し、返された `Response` をそのまま送ります。

```ts
import type { PrincipalSnapshot } from '@accesskit-js/core';
import {
  createBearerAuthenticator, createGateway, type BearerOptions, type Gateway,
} from '@accesskit-js/gateway';
import {
  listRoute, readRoute, receiptRoute, writeRoute,
  type ListRouteOptions, type ReadRouteOptions, type ReceiptRouteOptions, type WriteRouteOptions,
} from '@accesskit-js/gateway/facade';

interface TicketHost {
  readonly identity: BearerOptions<PrincipalSnapshot>;
  readonly monotonicNow: () => number;
  readonly detail: ReadRouteOptions<PrincipalSnapshot>['prepare'];
  readonly list: ListRouteOptions<PrincipalSnapshot>['prepare'];
  readonly write: WriteRouteOptions<PrincipalSnapshot>['prepare'];
  readonly receipt: ReceiptRouteOptions<PrincipalSnapshot>['prepare'];
}

export function ticketGateway(host: TicketHost): Gateway {
  const item = '/v1/tickets/:id';
  return createGateway<PrincipalSnapshot>({
    authenticate: createBearerAuthenticator(host.identity),
    monotonicNow: host.monotonicNow,
    routes: [
      readRoute({ path: item, prepare: host.detail }),
      listRoute({ path: '/v1/tickets', statuses: ['open', 'resolved', 'closed'], prepare: host.list }),
      writeRoute({ path: item, prepare: host.write }),
      receiptRoute({ path: '/v1/operations/:id', prepare: host.receipt }),
      receiptRoute({ path: '/v1/operations', operationIdInQuery: true, prepare: host.receipt }),
    ],
  });
}
```

`TicketHost` と `ticketGateway` は利用側の定義です。上のコードは登録方法を示しています。実際にDBと接続するには[参照ホストの準備手順](../../examples/reference-host/README.md)と[PostgreSQL用の構成](../../examples/reference-host/src/ticket-detail/pg-host.mjs)を参照してください。

### 認証と認可の責任分担

| 時点 | AccessKit が行うこと | ホストが用意・確認すること |
|---|---|---|
| 起動 | 信頼設定に基づく検証器の構成、ポリシーと保護設定の照合 | 管理者が固定した発行元、宛先、用途、鍵またはJWKS取得先、資源契約とDBの対応 |
| 認証 | Gateway が Bearer を取り出し、`verify(token, now, signal)` を呼ぶ。検証済みの `profileId`、`issuer`、`subject` を `resolve` に渡す | `identity.now` で壁時計を供給。署名等の検証後、Ticket では代理、HTTP対象外、期限切れ、失効済みの資格を拒否。期限・失効確認用の情報を要求ごとに保持 |
| 主体の確定 | `resolve` の `authenticated`、`rejected`、`unavailable` を区別する | 検証済みの3値から内部IDとテナントを解決し、現在の有効性、所属、役割、scope、権限版を照合。要求やトークンの役割をそのまま許可にしない |
| 操作の実行 | Facade が要求を検査し、認可・保護・強制処理を呼ぶ。結果に対応するHTTP応答を生成 | 必要な業務制約、担当、最新の権限・行版・資格を取引内と受渡し直前に再確認。必須検査・監査の失敗時に原文を返さない |

`resolve` にはトークン全体が渡りません。資格に依存する追加確認の位置は[本人確認の実装](../../examples/reference-host/src/ticket-detail/host.mjs)を参照してください。Ticket は本人のHTTPだけを扱います。処理期限には `monotonicNow` の単調時計を使い、認証前からの期限と `signal` を後続に渡します。再判定で期限を延長しません。

## 取引と監査を実装する

各 `prepare` では、認証済みの主体と要求に結び付いた処理だけを返します。本人確認に成功しても、Ticket では現在の担当と操作別の権限が必要です。制限行は必須拒否です。

| 操作 | ホストの実装ポイント |
|---|---|
| 詳細 | `load` でIDとテナントが一致する行を取得。許可項目だけを投影・検査し、`finalCheck` で行版・所属・期限を再確認します。拒否の必須記録を通知用の `settled` に任せません。 |
| 一覧 | `select(plan)` でテナント、認可条件、業務条件と絞込みを並び替え・件数制限より先に適用し、ID昇順で最大 `limit + 1` 件を取得。各行を再判定します。`finish` で先読みを含む行版と権限を確認し、続きの発行と監査を同じ取引で確定します。途中で失敗したページは返しません。 |
| 更新 | `prior` とロック下で操作IDと内容を照合。行と項目を再認可し、期待版を確認して更新します。更新後の再取得結果で `prepareResponse` を一度実行し、保護・必須検査の成功後に業務行・受領証・成功outboxを同時に確定します。 |
| 受領証 | `lookup` はテナント・本人・操作IDで限定。`visible` で現在も開示できるかを確認します。確定後の通信断や再送は[更新結果の確認手順](ticket.md#4-通信断や503の後に結果を確かめる)に従います。 |

[更新の実装](../../examples/reference-host/src/ticket-detail/operations.mjs)では、項目権限の拒否時に業務行を変更せず拒否監査を確定します。更新後の必須検査や `enqueueAuditEvent` が失敗したら、確定前の取引を取り消します。確定後は[配送処理](../../examples/reference-host/src/ticket-detail/pg-delivery.mjs)が別接続で送信します。受信側は同一イベントIDの重複を除きます。受領証は業務更新の確定を示し、監査の配送完了は別に確認します。

### 個別の部品を直接使う場合

- `enforceRead` の結果は `deliver` または `refused` です。`enforceWrite` は `refused`、`rejected`、`commit_unknown`、`committed` を区別します。結果が不明なら受領証で確認します。確定後も本文を返せない場合があります。
- `planAccess` が `ok` の場合だけ検索計画を適用します。SQLに変換できなければ停止します。ホスト自身でページ制御する場合は `listPage` と `listPresenterOf` を組み合わせます。同じページに `listRoute` を重ねません。
- Facade が強制処理を呼ぶ経路では、ホストが同じ更新を再実行しないでください。投影しただけの値を送らず、保護済みの応答を再構築しません。[ホストの型と処理順](../plan/v2-11/public-api.md)に詳しい戻り値をまとめています。

## 公開入口の一覧

ESM の名前付きimportを使い、型は `import type` で参照します。13パッケージの20入口を用途別に示します。表はよく使う関数と型の抜粋です。[推奨APIと主な型](../plan/v2-11/public-api.md)と[配布物の全export](../../test/consumer/public-surface.json)も参照してください。`dist/` や `src/` は直接参照しません。

### 定義・認可・保護

| import 元 | 関数 | 型 | 用途 |
|---|---|---|---|
| `@accesskit-js/contract` | `akField`, `defineResourceContract`, `stripAkMeta` | `CompiledResourceContract` | 生成用の定義と公開Schema |
| `@accesskit-js/core` | `compilePolicy`, `authorize`, `planAccess` | `PrincipalSnapshot`, `AuthorizationDecision`, `QueryPlan` | ポリシーの照合、行・項目の判定 |
| `@accesskit-js/provider-casl` | `createCaslProvider` | — | core に注入する条件評価器 |
| `@accesskit-js/protector-json` | `compileProtectionProfile`, `validateWrite`, `protectRead` | `ProtectedResponse` | 変更の検証と読取結果の保護 |
| `@accesskit-js/enforcement` | `enforceRead`, `enforceWrite`, `listPresenterOf` | `ReadPlan`, `WritePlan` | 認可、保護、最終確認の実行 |

### 認証・HTTP

| import 元 | 関数 | 型 | 用途 |
|---|---|---|---|
| `@accesskit-js/identity-jose` | `compileTokenProfiles`, `createKeySet`, `verifyAccessToken` | `VerifyResult` | 信頼設定とアクセストークンの検証 |
| `@accesskit-js/identity-jose/jwks` | `createJwksVerifier` | `JwksVerifierOptions` | ホスト指定の鍵取得と検証 |
| `@accesskit-js/gateway` | `createGateway`, `createBearerAuthenticator` | `Gateway`, `BearerOptions` | HTTP受付と認証 |
| `@accesskit-js/gateway/facade` | `readRoute`, `listRoute`, `writeRoute`, `receiptRoute`, `upstreamLoad`, `fixedRoute` | `ReadSetup`, `ListSetup`, `WriteSetup` | 経路登録と強制処理 |
| `@accesskit-js/gateway/json` | `parseStrictJson`, `withinJsonLimits` | `JsonResult` | 入力の構文・上限検査 |
| `@accesskit-js/gateway/upstream` | `createUpstream` | `UpstreamOptions` | 登録済み上流の呼出し |

### 自由文検査

| import 元 | 関数 | 型 | 用途 |
|---|---|---|---|
| `@accesskit-js/dlp` | `compileDlpProfile`, `createScanner` | `RegisteredDetector`, `DlpScanResult` | 必須検査と判定の集約 |
| `@accesskit-js/dlp-detectors/email` | `emailDetector` | — | メールアドレス |
| `@accesskit-js/dlp-detectors/phone` | `phoneDetector` | — | 国内電話番号 |
| `@accesskit-js/dlp-secretlint` | `secretlintDetector` | — | 資格情報の固定ルール。Node.js専用 |

### PostgreSQL・監査

| import 元 | 関数 | 型 | 用途 |
|---|---|---|---|
| `@accesskit-js/plan-kysely` | `checkMapping`, `checkRls`, `withAuthzContext`, `whereOf`, `pageOf` | `PlanMapping` | 列対応、行レベルセキュリティ、検索条件 |
| `@accesskit-js/plan-kysely/list` | `checkListResource`, `listPage` | `ListResource` | 一覧の構成確認、独立したページ制御 |
| `@accesskit-js/plan-kysely/cursor` | `checkCursorTable`, `findCursor`, `issueCursor`, `forgetCursor` | `CursorRecord` | 継続位置の検証と管理 |
| `@accesskit-js/audit` | `validateAuditEvent` | `AuditEvent`, `AuditSink` | 監査イベントと配送先の契約 |
| `@accesskit-js/audit-kysely` | `checkOutboxTable`, `enqueueAuditEvent`, `deliverOnce` | `DeliveryOptions` | 取引内での記録と確定後の配送 |

Node.js は `>=26.13.0 <27`、参照DBは PostgreSQL 17.12以上の17系・UTF-8です。Kysely 0.29.9 と core はそれぞれホストと同じインスタンスを使います。Gateway 本体と Facade では必要なpeerが異なります。Facade には core、enforcement、protector-json も必要です。[配布仕様](../plan/rel-01/distribution.md)と[実行環境ごとの検証範囲](../plan/v2-12/runtime-matrix.md)を確認してください。
