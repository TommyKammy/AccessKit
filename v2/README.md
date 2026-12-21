# AccessKit v2

人間向け HTTP API と AI エージェント向け MCP ツールで、業務データの認可・保護・監査を共有する組み込み型の TypeScript ライブラリです。

[ADR-062](../docs/adr/ADR-062-one-accesskit.md)に基づき、v2の成果をv1に統合し、一つのAccessKitとして開発します。統合準備中は[ADR-061](../docs/adr/ADR-061-staged-v2-integration.md)に従い、この `v2/` が以後の開発起点です。[V2-02の依存審査](../docs/measurements/V2-02-dependencies.md)を経て、[V2-03](../docs/measurements/V2-03-workspace.md)で既存製品と別のworkspace・CIに移しました。既存製品の実行経路・公開対象は変わりません。[V2-04の比較記録](../docs/measurements/V2-04-reference-comparison.md)に、両側の合成試験と統合前に解決する差分をまとめています。

**製品受入は保留中です。** 移設前の正式比較では特権HTTP詳細のp95増分が +5.702667 msでNO-GOでした。[ADR-002](docs/adr/ADR-002-pause-performance-tuning.md)により追加最適化は保留中です。移設後のWeek 6総合判定と独立レビューは未実施です。実ホスト観測は対象・期間の指定待ちです。日本語・混在文の氏名に見落としがあり、該当経路の提供、二重強制、切替、公開は保留しています。

[Option D と判定条件](docs/adr/ADR-001-why-accesskit-v2-over-raw-casl.md) · [D01〜D12](docs/plan/option-d.md) · [比較・継承表](docs/background/v2-review-and-decision-background.md) · [段階統合](docs/plan/upstream-integration.md) · [参照ホストの受入条件](docs/plan/d03-host-contract.md)

## 実証すること

[Ticket 契約](examples/v2-mvp/src/ticket.contract.ts) で機密分類、書込候補、自由記述、チャネル別の保護条件を宣言します。[ポリシー](examples/v2-mvp/src/ticket.policy.ts) が誰にどの行・項目を許すかを決め、[HTTP](examples/v2-mvp/src/ticket.routes.ts) と [MCP](examples/v2-mvp/src/ticket.mcp.ts) が取得処理を共有します。

対象は `GET /v1/tickets`、`GET /v1/tickets/:id`、`PATCH /v1/tickets/:id`、`tickets.get_context` です。機密項目を追加したときの変更箇所、応答と監査、代理実行の範囲、障害時の挙動を確認します。[CASL 基準実装](examples/baseline-casl/src/app.ts) と共通の HTTP 機能を揃えて比較し、MCP と2資源目の追加工数も測ります。

詳細と一覧は配列要素にも分類を適用します。オブジェクト内の配列は `field.notes[]`、配列内のオブジェクトの項目は `field[].label` のように索引化します。各リーフに `akField` を指定してください。TypeBoxの `Type.Union` はスカラー型の選択肢に限ります。オブジェクトや配列を含むUnion、`Type.Intersect`、動的キーのRecordなど、子項目をたどれない複合型は契約の定義時に拒否します。資源全体の読取許可には、親に分類がない場合も宣言済みのオブジェクトと配列が含まれます。親項目の許可があっても、本人または委任先のポリシーで拒否された子項目は返しません。配列内では `field[].label` と `field.label` のどちらの拒否も適用します。

子項目だけに読取許可がある場合、親はその項目に到達するためにだけ使います。例えば `details.label` を許可しても `details.secret` は返しません。委任時は子項目ごとに本人と委任先の許可を照合します。許可外の項目、除去対象の項目、除去対象の配列要素は、値を読み出す前に除外します。

PATCHは最上位の項目ごとに値全体を置換します。`writable` の既定値は `false` です。オブジェクトや配列を書き込むには、親、配下の名前付き項目、分類した配列要素のすべてに `writable: true` を指定します。配列要素の構造だけを表す分類のないオブジェクトは、子の宣言を検査します。読み取り専用と書き込み可能な項目が同じ置換範囲に混在する契約は定義時に拒否します。`index.writableFields` には置換可能な最上位キーだけを登録します。PATCHスキーマではこれらを任意項目とし、ネストした入力でも未宣言のキーを拒否します。

版番号などの必須入力は `patchRequiredFields` に指定します。必須項目と置換可能なキーが重複すると、契約の定義時に拒否します。例えば `version` は読取スキーマで読み取り専用にし、PATCHでは1以上の整数として必須にします。

PATCHでオブジェクトや配列を置き換えるときは、省略した子項目も消える可能性があります。置換範囲に本人か委任先が更新を拒否した項目があれば、更新全体を拒否し、拒否監査を記録します。

スカラー項目では、保存データの値が宣言した型やリテラルに合わない場合、その項目または配列要素を応答から除きます。除外したパスを `redactedFields` に記録し、値はDLPにも渡しません。

TicketのHTTP一覧はCASL基準実装とv2で同じ入力を受け付けます。`limit` が未指定または正の整数として解釈できない場合は20件、50を超えた場合は50件です。空または不正な `cursor` にはHTTP 400を返します。

一覧の続きは、直前の応答の `nextCursor` を変更せずに `cursor` として渡します。カーソルの時刻はUTCで、西暦4桁（0001〜9999）、小数秒6桁（マイクロ秒）を使用します。従来の小数秒3桁（ミリ秒）も受け付けます。年0000、符号付きの拡張年、存在しない日付はDB照会前に拒否します。HTTPとMCPは共通の形式で検証し、不正な値を受け取った場合は `VALIDATION_FAILED` を返します。SQLの生成時は契約にある識別子を検査してから、テナント列、条件列、テーブル別名を二重引用符で囲みます。

### Project の比較例

D10の導入量比較では、両案に `GET /v1/projects`、`GET /v1/projects/:id`、`PATCH /v1/projects/:id` を追加しました。Dでは [createReferenceApp](examples/v2-mvp/src/app.ts) にPGプール、JWT検証設定、DLPクライアントを渡します。戻り値とトークン解決処理を [createReferenceMcp](examples/v2-mvp/src/project.mcp.ts) に渡すと、委任必須の `projects.get_context` と `tickets.get_context` が同じサーバーで動作します。Aの `createBaselineApp` にもDLPクライアントが必要です。

[Projectの契約とポリシー](examples/v2-mvp/src/project.contract.ts)では `projects:read` と `projects:write` を分離します。請求コードは本人managerだけが更新でき、開示にはさらに `pii:read_raw` が必要です。Projectは通常構成の比較用です。D09の処理中の再確認はTicket専用です。

### Shadowの参照検証

D11 の [参照ホスト](test/gate/d11.live.test.ts) は既存側だけで応答・更新・監査を決めます。[ShadowModeWrapper](packages/enforce/src/shadow.ts) は既定で比較完了を待たずに既存応答を返します。`inspectLegacy` で開示済みの `projection` とマスク対象のキー名を渡すと、一覧の全行・順序・配列・カーソルと項目ごとの差をメモリ内で数えます。`topLevelKeys` の互換モードは項目名の比較に限られます。処理中の生データをログに出さず、`onError` とホスト側の対象件数を独立して記録してください。

[比較処理](scripts/shadow-ticket.ts) は読取専用の同一スナップショットと要求内のDLP結果を使い、PATCHは更新前の許否だけを返します。通常の `enforceRead` や `enforceWrite` には監査や更新の副作用があります。比較用コールバックの接続権限・副作用はホスト側で制限してください。対象ホスト・期間が指定されるまで実観測は保留します。

### 受付時の失効確認

参照試験では `JwtContextFactory` に `clockToleranceSec: 0` とホストの `isCurrent(ctx, tokenId)` を設定します。署名検証済みの凍結コンテキストと署名済み `jti` を使い、現在の所属、本人・代理の範囲、委任、チャネル、ポリシー版をホストの正本と照合してください。ホスト側で照会期限を設定し、確認できないときは許可しないでください。未設定時は正本の照合を行いません。受付後も照合する参照構成では [createFreshTicketHost](examples/v2-mvp/src/ticket.session.ts) の戻り値をHTTP・MCPに渡し、正本の変更を同じインスタンスの `replace` で確定します。署名済みの情報と処理中の状態を照合し、確定前と応答引渡し前に取得結果を比較します。通常の `pool`・`enforcer` を直接渡す構成ではこの再確認は動きません。単一プロセスとPGのテーブルロックを使う参照試験の適用範囲はD09の記録を参照してください。

## パッケージと責務

| パッケージ | 主な役割 | 依存するワークスペース内パッケージ |
|---|---|---|
| [contract](packages/contract/src/index.ts) | TypeBox の `x-ak`、契約、JWT 検証と不変の `SecurityContext` | なし |
| [authz-casl](packages/authz-casl/src/index.ts) | 本人・委任後の二重評価、PG 行条件、保護指示 | contract |
| [protect](packages/protect/src/index.ts) | 深度2＋配列の投影、マスク、条件付き Presidio、確定 bytes | contract、authz-casl |
| [enforce](packages/enforce/src/index.ts) | 一覧・詳細・更新、同一 TX 監査、OTel、Shadow、Hono | contract、authz-casl、protect |
| [adapter-mcp](packages/adapter-mcp/src/index.ts) | MCP SDK 登録、チャネル固定、委任確認、応答への変換 | contract、protect、enforce |

[脅威モデル](docs/security/THREAT_MODEL.md) に信頼境界と障害時の要件をまとめています。ホストは権限情報の鮮度、DB 取得と更新の整合性、監査配送、利用制限を担います。Node 22.12 以上を基準とし、コアは Web 標準 API に限定します。D02 で、5パッケージの配布物を使った代理 MCP 読取を Node とローカル workerd で確認しました。Cloudflare 本番環境は未検証です。

## 開発と検証

[専用CI](../.github/workflows/accesskit-v2.yml)の環境は Node 22.12.0、pnpm 12.23.0 です。リポジトリ直下から `cd v2` して実行します。CIではGitのsparse checkoutを使い、ルートの製品コードやlockfileを取得せずに検証します。ルートの依存導入は不要です。検証コピーには `v2/` とルートの専用workflowの両方が必要です。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck
AK_SEED=20261220 AK_RUNS=500 pnpm run test:unit
pnpm run package:check
pnpm audit
```

単体試験はDBとPresidioに接続しません。配布物試験では5つのtarballを一時的な利用側に固定導入し、Nodeとworkerdで検査します。既定はオフラインです。CIとWeek 6では `pnpm run package:check --prefer-offline` で公式レジストリから不足するメタデータなどを取得できます。どちらも固定lockfileと14日の待機期間を適用します。

### PostgreSQL 16 と Presidio

Dockerからこのworkspaceの初期化SQL・readinessスクリプトを読み取れることを確認します。以下を順番に実行し、失敗時は中断します。起動試験は過去の `docs/measurements/v2-startup.json` を上書きしないため、再実行前に結果を別名で保管してください。

```bash
python3 -B -m unittest discover -s test/scripts -p 'test_*.py'
pnpm run test:startup:matrix
AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000 pnpm exec tsx scripts/with-fixtures.ts test:live test:gate
```

[準備確認](scripts/presidio_readiness.py)では合成文のメールアドレスと電話番号を使い、Analyzerが両方の範囲を検出し、Anonymizerが指定した両方を置換できることを各サービスで確認します。準備完了後の最初の業務要求は再試行しません。

起動試験では専用のComposeプロジェクトで初回と再起動の計5条件を確認します。[結合試験](scripts/with-fixtures.ts)も毎回新しいプロジェクトを使用します。接続情報は自動生成し、loopbackの動的ポートを照合します。DBは専用マーカーが必須で、停止時にtmpfsのデータが消えます。合成データ限定です。汎用のDBや実ホストを指定しないでください。

### 正式計測の再開時

[計測手順](docs/plan/d03-measurement-protocol.md)に従い、同じ候補・lockfileで `pnpm exec tsx scripts/with-fixtures.ts bench:d12 bench:baseline gate:week6` を実行します。計測はチケットを更新し監査表を消去します。区間診断は同じランナーに `profile:read` または `profile:patch` を単独で渡します。過去の記録は新候補の合格証拠に使いません。生の計測出力はローカルに保管し、公開可能な要約だけをリポジトリ直下の `docs/measurements/` に残します。

## License

MIT
