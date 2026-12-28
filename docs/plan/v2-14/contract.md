# V2-14　資源定義とTicketの契約生成

[ADR-065](../../adr/ADR-065-unified-architecture.md)の定義工程と[ADR-066の公開API](../v2-11/public-api.md)を実装した。[検証記録](../../measurements/V2-14-contract.md)に移植範囲と確認結果を示す。

## 生成と照合

管理者が[定義用のTypeScriptパッケージ](../../../packages/contract/src/index.ts)とTypeBoxを使って資源を記述する。[Ticket定義](../../../examples/reference-host/config/ticket-contract.mjs)はビルド専用。ルートから実行する。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build:ticket
pnpm run check:generated
pnpm test
```

[生成スクリプト](../../../examples/reference-host/build-ticket.mjs)が[ホスト側のcatalog](../../../examples/reference-host/config/ticket-catalog.json)と資源名、項目の型、読取・変更上限を照合する。役割、条件属性、禁止項目とポリシーはホストが管理する。生成する[参照ホスト用JSON](../../../examples/reference-host/config/ticket-detail.generated.json)には版、列と分類、公開読取Schema、照合済みのcatalogを収める。分類を含むためファイル全体は内部用。実行側は生成器を読み込まない。

`build:ticket` で書き換えるのはこのJSONだけ。`check:generated` は再生成結果とファイルのバイト一致を確認する。テストは[手書きのTicket期待表](../../../test/contracts/v2-14-ticket.test.mjs)と[構造化データの期待表](../../../test/contracts/v2-14-structure.test.mjs)を別に保持する。差異が出たら定義と独立した根拠を確認し、期待表を生成結果で上書きしない。

## 定義用API

- `akField` で末端に `sensitivity` を指定する。既定の `mask` はPUBLIC・INTERNALで `none`、PIIで `redact_fixed`、RESTRICTEDで `remove`。PII・RESTRICTEDは既定で `auditAccess` を有効にする。`freeText` と `writable` の既定はfalse。分類情報だけで検査や監査の実行を保証しない。
- `defineResourceContract` に `name`、`version`、`tenantColumn`、`versionColumn`、`readSchema`、`fieldMappings` を渡す。管理者がレビューする定義コードを対象とし、要求からSchemaや正規表現を受け取らない。構成エラーはTypeError等で生成を止める。生成後のデータとSchemaを再帰的に凍結する。
- `stripAkMeta` はコピーから `x-ak` を再帰除去する。項目選別は行わない。外部向けには非公開の枝を先に取り除いた `publicSchemas` を使用する。ホストの実際の権限による絞込みが別途必要。

| 生成結果 | 利用方法 |
|---|---|
| `index` | 末端のパスをキーとし、項目ID、列、型、分類を保持する。除外する項目も内部で識別する |
| `catalogFields`、`readFields`、`writeFields` | 公開候補の項目と型、読取・変更の上限を項目IDで表す。ホストが権限を与えた範囲に限定する |
| `writableKeys` | PATCHで置換できる最上位キー。許可された末端が一つあるだけでは親全体を更新できない |
| `readSchema`、`listEnvelopeSchema`、`patchSchema` | 内部の分類付き検証用。各オブジェクトを閉じ、更新要求は外側の包みも検証する |
| `publicSchemas.read / list / patch` | `remove` の項目、空になる親、不要な必須名、分類を除いたJSON Schema。DB列や認可条件を付け足さない |

### 文字列の境界

文字列の `minLength` と `maxLength` はUnicodeコードポイント数。たとえば `📕a` は2文字として扱う。公開JSON Schemaと構造化読取の設定には長さの制約を残し、内部のTypeBox検証用にはサロゲートペアを1文字として数えるパターンを生成する。管理者指定の `pattern` は、文字列であることを確認したうえで公開SchemaのAjvと同じUnicodeモード（`u`）で照合する。たとえば `^..-[0-9]+$` と上限5文字の組合せでは `📕A-12` を許可し、`📕-123` は拒否する。文字列以外は暗黙変換しない。

`pattern` 付き項目の検証ノードは `[Kind] === 'Intersect'` で、文字列と正規表現の積になる。`pattern` なしでは `[Kind] === 'String'` になる。`readSchema` の型はオブジェクト、配列、nullableな共用体の内側まで両方の可能性を表し、`Static` の文字列型と省略可否を維持する。項目型には `index`、外部向け制約には `publicSchemas` を使う。

`stripAkMeta` は元の `minLength`、`maxLength`、`pattern` を復元して分類を除く。`Type.Partial` や `Type.Required` の適用後も派生先の必須項目を維持する。同じ版の `@accesskit-js/contract` を別々に読み込んだ場合も、検証ノードに付けた共通のシンボルから文字列制約を取得する。内部SchemaのJSON化ではシンボルが失われるため、変換はシリアライズ前に行う。構造化読取で管理者指定の正規表現を実行しない制約は維持する。

#### 派生Schemaの扱い

生成済みの `readSchema` に `Type.Partial` や `Type.Required` を適用して別の契約を定義すると、各項目の元の文字列制約を復元し、現在の `x-ak` と必須指定を使って再検証する。`readProtection.schema` には分類を残し、`stripAkMeta` では除去する。

管理者指定の `pattern` がない文字列のコピーに `minLength` や `maxLength` を追加すると、元の制約と追加した制約の両方を満たす範囲になる。上限5に上限1を加えると1、上限8を加えると5になる。派生後の検証には `defineResourceContract` で再生成した `readSchema` を使う。コピーに直接追加した長さをTypeBoxで検証するとUTF-16単位になる。

元が無制約の `Type.String()` でも、追加した長さの上下限は0以上の安全な整数で、下限が上限以下であることを両入口で確認する。範囲が空になる変更、内部の長さ判定用 `pattern` や `allOf` の書換え、`Intersect` への長さの直接追加は `defineResourceContract` と `stripAkMeta` がTypeErrorで拒否する。制約を広げる場合や管理者指定の正規表現を変える場合は、元の定義で `akField(Type.String({ maxLength: 8 }), meta)` のように文字列項目を作り直して契約を再生成する。

### 整数の境界

整数で省略した下限・上限はそれぞれ `Number.MIN_SAFE_INTEGER` と `Number.MAX_SAFE_INTEGER`。unionの各候補、一覧の各要素、変更可能な項目のPATCHにも適用する。既存の定義は再生成し、範囲外の整数を送る利用側は値の表現を見直す。[境界の照合試験](../../../test/contracts/v2-16-structure.test.mjs)で内部・公開・保護の結果を比較する。

### 構造と対応

`fieldMappings` の各要素は `{ path, id, column }`。たとえば `entries[].body` は全要素の本文を示し、項目ID `body` とDB列 `lines` に対応する。項目IDとパスはそれぞれ一意。最上位の同じJSON値に属する末端は同じ列に対応させ、異なる最上位キーで列を共有しない。DBのテナント列・版列は分離する。未知・欠落・重複した対応、予約名、未分類、開いたオブジェクト、未対応の型は拒否する。

名前付き項目は最大2段。配列要素を段数に加算せず、配列の直接の入れ子は扱わない。文字列、整数、真偽値と、同じ基本型に収まるリテラルやnullを含むunionを扱う。複合型をunionに隠さない。書込可能な部分木は親と全末端の明示的な許可が一致する場合のみ一括置換候補になる。省略可能な読取専用の子も例外にしない。

**[V2-16で確認した実行条件](../v2-16/protection.md)**　配列は全要素の各末端を個別に判定し、親から許可を継承しない。必須項目の欠落、型不正、未知項目は全体を拒否する。省略可能な項目の欠落と空配列はそのまま扱う。検査対象の自由記述は各要素を検査し、検査失敗時には部分応答も返さない。内部用の `readProtection` には資源名、版、分類を含むSchemaと項目索引を保存する。構造化読取を有効にした経路だけで利用し、公開Schemaに含めない。

## Ticket固有の条件

[ADR-063の契約](../v2-05/ticket-contract.md)に従い、読取は `id / title / status`、変更は `title / status`。タイトルは制御文字を除く1〜200コードポイント。TypeBoxの長さ判定はUTF-16単位のため、ペアを1文字として扱うパターンを使う。状態は `open / resolved / closed`。`operationId` と `expectedVersion` は可視ASCIIの1〜256文字、`patch` は空にできない。一覧終端では `nextCursor` を省略する。ページ上限、期限、認可、検査、監査、取引は引き続きホストと実行用パッケージで検証する。

旧workspaceのJWT、代理実行、チャネル既定値、MCPは取り込まない。[ADR-068](../../adr/ADR-068-deferred-mcp-delegation.md)に基づく保存対象と、本人HTTPで必要な検証を分ける。
