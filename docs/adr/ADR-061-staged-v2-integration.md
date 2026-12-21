# ADR-061 | 既存AccessKitにv2を段階的に統合する

- Status: accepted（2026-12-20 PO決定。提案どおり、段階1・2を採択）
- Date: 2026-12-20
- Owner: PO
- 起案の基点　[main の ab926d7](https://github.com/TommyKammy/AccessKit/commit/ab926d798ab0892f7f16d496b88c6391dfbd9f20)（PR #103、RV-08）
- 関係　[既存製品の範囲](../measurements/DOC-12-v0-1-release-scope.md)・[G1の受入](../measurements/G1-03e-g1-gate-report.md)・[段階移行](ADR-054-shadow-evaluation-and-dual-enforcement.md)・[不変条件](../plan/v0.1/docs/12_Security_Invariants.md)

**追補**　[ADR-062](ADR-062-one-accesskit.md)で、同居・参照比較の先にある単一製品への統合を決定した。このADRの互換性と分離の条件は、比較基準を保つために段階1・2で適用する。

## Context

既存AccessKitは13パッケージで、ホストによる権限の確定、一覧、受領証、監査配送、Gatewayなどを提供・検証してきた。別に開発したv2は、分類、投影、書込候補を一つの `ResourceContract` に記述し、ネスト・配列を含むHTTPと代理MCPで共有する5パッケージの実証である。既存側で修正が進むほど、別々の開発場所ではどの保証をどの版まで引き継いだかを追いにくい。

v2の比較対象AはCASLと補助関数を使う参照アプリであり、既存製品との互換性は別に検証する。既存側のG1はGatewayの受入を指し、v2のWeek 6のG1〜G5とは判定対象が異なる。

## Decision

**このリポジトリの `main` を統合先とし、まず `v2/` に独立した検証用workspaceを置く。** 採択の対象は、下記の段階1と、合成データだけを使う段階2まで。既存の製品配布、公開API、依存、認可経路、データ形式は維持する。v2の出荷、実ホストへの適用、旧版の終了を決める権限はPOに残る。

### 1. 同じリポジトリで別々に検証する

| 境界 | 既存側 | v2側 |
|---|---|---|
| 配置 | ルートの `packages/*`、`examples/*`、Node 26以上 | `v2/packages/*`、`v2/examples/*`、Node 22.12以上。contract → authz-casl → protect → enforce → adapter-mcp の順に依存先を先に置く |
| ビルド | 既存のworkspace、lockfile、型・生成物・境界検査を維持 | `v2/` に専用のpackage.json、workspace、lockfile、TypeScript設定、境界検査を置く。両側ともpnpm 12.23.0 |
| 設計と記録 | リポジトリ共通の決定は `docs/adr/`。凍結した `docs/plan/v0.1/` と `poc/g0/` は変更しない | v2固有の決定は `v2/docs/adr/` に置き、引用時は「v2 ADR-001（Option D）」「v2 ADR-002（性能最適化の一時保留）」と区別する |
| 保守 | 既存製品の担当が既存契約と回帰試験を維持 | v2担当が上流の差分、対応する期待値、未対応の項目を追跡。独立レビュアーが実装と判定証拠を照合 |

両側の製品コード間のimport、相互のworkspace依存、相手の生成物の参照を禁止する。v2を既存の公開対象・配布物・既定の起動経路に加えない。検証用のローカルpackは専用の利用側試験に限る。同居後のv2の変更はこのリポジトリを正本とし、元の候補は出所照合用に残す。

- **取込み前**　その時点の `origin/main` を確認し、基点以降の変更を下表に反映する。入力一覧と候補のハッシュを照合し、持ち込むファイル、除外した記録、変更理由を残す。[作業規約](../../AGENTS.md)に従い、合成データと公開可能な資料を選別する。
- **依存の受入**　[ADR-019](ADR-019-supply-chain-install-policy.md)を両側に適用する。起案時の候補は直接依存に範囲指定があり、v2のworkspaceに公開後14日の待機設定がない。導入前に外部依存の版を固定し、公式レジストリ、公開日、整合性、ライセンス、保守者、advisoryを確認する。`minimumReleaseAge: 20160`、`onlyBuiltDependencies: []`、`--frozen-lockfile --ignore-scripts` を適用し、SBOMを分けて残す。
- **CI**　リポジトリ直下の `.github/workflows/` にv2専用の検証を追加する。現候補のActionsのタグ参照を既存CIと同じ審査済みコミット固定方式に合わせる。実行ディレクトリ、Node、キャッシュキー、依存導入、成果物を分ける。既存側の性能・メモリを含む検査は維持する。
- **候補識別**　現行のv2の候補識別処理は作業起点の配下だけを読む。移設時は実際に動くルートのv2用workflowと参照設定も検証用コピーと識別対象に含める。統合コミット、候補入力、両lockfile、実効CIの版を記録する。移設後は新候補として検証する。

### 2. 参照ホストで互換性を確かめる

合成データでTicketの詳細・一覧・PATCHから始める。比較用コードは試験側に閉じ、両実装の公開入口と独立した期待表を使う。既存側とv2が同じ状態・権限版を見たことを確認できない比較は未完とする。

| 責務と根拠 | 既存側に残すもの・比較条件 |
|---|---|
| 主体・権限・失効　[ADR-003](ADR-003-mandatory-deny-separate.md)・[016](ADR-016-composite-access-epoch.md)・[058](ADR-058-jose-identity-adapter.md) | ホストによる主体・所属の確定、mandatory deny、テナント境界、失効後の再確認。v2のJWTとポリシーだけで同等と扱わず、拒否・エラー・確定時の差を説明する |
| 委譲　[ADR-036](ADR-036-actor-and-delegation.md) | `strict/1` を維持。v2の本人と代理の権限の積は隔離した合成試験に限定する。既存側で代理連携に着手する前に委譲範囲・失効・証跡・semanticsVersionと移行方法を別途決定する |
| 一覧と投影　[ADR-039](ADR-039-list-cursor-and-filter.md)・[055](ADR-055-promoting-postgresql-references.md) | 絞込みとLIMITの順序、cursorの束縛、非表示行、ネスト・配列の開示項目を照合する。既存ページに出ない行の差も別途比較する |
| 更新と監査　[ADR-041](ADR-041-operation-receipt-and-audit-outbox.md)・[057](ADR-057-promoting-postgresql-outbox.md) | 業務更新・受領証・outboxの同一取引、再送、配送を維持。v2の更新と監査の原子性だけでは受領証・再生の同等性を示せない。実書込試験は互いに独立した一時DBで行う |
| DLP　[ADR-050](ADR-050-dlp-in-enforcement.md)・[053](ADR-053-reference-host-dlp.md) | 既存の入力・出力検査と障害時の拒否を維持。v2での条件付きPresidioの呼出条件、障害時の原文0バイト、言語別の検出結果を分けて検証する |
| Gateway・Facade　[ADR-059](ADR-059-hono-gateway.md)・[060](ADR-060-composed-routes-and-upstream.md) | 登録経路、認証、HTTPの制限、status、etag、確定した応答bytes、[RV-08の未読本文が残り得る場合の接続終了](../measurements/RV-08-gateway-close.md)を維持。既存の入口をv2のHono例に差し替えない |

Shadowでは既存側だけが応答、業務更新、受領証、監査、cursorを決める。v2は同一スナップショットで読取専用の評価を行い、値を含めず差分を集計する。非対応の機能は未対応として一覧に残し、適用対象から外す。

### 3. 実ホスト以降の判断は分ける

[ADR-054](ADR-054-shadow-evaluation-and-dual-enforcement.md)を維持する。実ホストの観測はPOが対象と期間を別途指定し、ホスト・運用担当と停止手順を合意した後に判断する。観測許可に負荷試験やDB初期化は含めない。実観測はv2のG5に必要なため、観測開始の条件にG5完了を置かない。

二重強制の提案には、対象の互換性、実観測、導入先の性能目標と負荷評価、同一候補でのv2の全必須条件の合格が必要。採用時は対象資源・操作ごとに両側の許可を必須とし、開示項目は積集合とする。二重強制、切替、パッケージ公開、既存版の終了は個別にPOが判断する。

## Alternatives

- **別リポジトリで継続**　移設費用が小さい。上流の修正と比較用fixtureの対応を継続して二か所で追う必要がある。段階1の分離条件を満たせない場合の退避先とする。
- **最初からルートのworkspaceへ統合**　依存管理は一つになる。Nodeの要件、生成物、公開範囲、CIを同時に変えるため、どの変更が回帰の原因かを切り分けにくい。
- **提案する同居方式**　依存審査とCIの維持費は二系統分になる。一つの変更履歴で保証の差を追え、既存側を保ったまま検証を中止できる。

## Security invariants

[INV-01〜19](../plan/v0.1/docs/12_Security_Invariants.md)の既存保証を維持する。特に拒否・未対応・失効を許可に変えず、観測は業務への副作用を持たない。観測の失敗を一致に数えない。比較・診断に原文、主体ID、トークンを記録しない。比較の停止によって既存の強制範囲を狭めない。

## Compatibility

このADRによる既存契約、fixture、DB、公開名、`strict/1` の変更はない。v2の参照仕様と相違する項目は「同等を確認」「差分あり」「未対応」「未確認」に分け、対象、期待値の由来、試験、責任者、解消条件を記録する。既存の意味論や公開契約を変える場合は、別のADRと移行手順を先に決める。

## Verification evidence

**起案時点の記録**　v2の2026-12-20の独立レビュー対象は次の一組。ハッシュはv2の入力一覧と固定依存を指す。

- 入力一覧（139件）のSHA-256　`d1266a89e965b0510f6fd45333daad80b3ca21f1b0168bb27aaa5627db605b1c`
- lockfileのSHA-256　`1395910af71b41204534ae48508cb3e2bb55deec70c4b5d58befe5ad80f21f33`
- v2側の記録名　`2026-12-20-patch-pair-review.md`、`2026-12-20-patch-pair-review-decision.json`

起案時の候補は **NO-GO**。正式比較の特権HTTP詳細の3組目でp95増分が +5.702667 msとなり、上限 +5 msを超えた。G3と独立レビューは同じ超過を反映し、実ホスト観測は未実施。v2 ADR-002は追加最適化を保留し、合格基準を維持している。日本語・混在文の氏名の見落としもあり、該当経路の提供は保留中。以上は移設前の証拠である。

**同居・参照比較の受入条件**　各変更を1 Issue = 1 deltaで分け、次の結果を記録する。

1. **同居**　空環境から各側を単独で導入・ビルドでき、相互依存がない。既存の全CIが合格し、既存のlockfile、公開API、配布対象が不変。v2の型・境界・単体・配布物、使い捨てPGと実Presidioによる結合・Gate試験が合格する。既知のWeek 6未達はそのまま報告し、同居できたことを製品受入に数えない。
2. **参照比較**　同等とした操作は独立した期待値と一致し、全差分を分類・説明できる。区間ごとに分母を復元でき、正常比較の欠測・未完了・評価エラー・既存応答bytesの変化・追加の業務書込と監査は各0件。障害注入を別集計し、比較停止と既存経路の継続を確認する。

## Rollback

同居の検査に失敗したら取込みを止め、先に入れたv2専用の変更は逆順に取り消す。既存のCIと配布物を再確認する。参照比較で副作用や欠損が出たら比較だけを停止し、停止区間も記録する。二重強制以降の復旧は別途承認した手順に従い、自動で片側の強制を外さない。

## PO決定と進捗

2026-12-20、POは段階1の独立workspaceでの同居と段階2の合成データによる参照比較を提案どおり採用した。最初の変更は[持込み対象と依存の審査記録](../measurements/V2-01-intake.md)に限定する。採択は個々の依存の例外承認を含まない。実ホストと期間の指定、push、PR作成、公開は別判断とする。

2026-12-20、[V2-02](../measurements/V2-02-dependencies.md)で移設前のv2のnpm依存を是正し、再審査に合格した。同居と参照比較の受入は未実施。

2026-12-20、[V2-03](../measurements/V2-03-workspace.md)で[v2専用workspace](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/README.md)と[専用CI](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/.github/workflows/accesskit-v2.yml)を追加した。ローカル検証の結果とリモートCIの実行状態を分けて記録する。同居の受入後に合成データで参照比較を行う。製品判定は[v2 ADR-001](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/adr/ADR-001-why-accesskit-v2-over-raw-casl.md)、追加の性能最適化の保留は[v2 ADR-002](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/adr/ADR-002-pause-performance-tuning.md)に従う。

2026-12-21、[PR #104](https://github.com/TommyKammy/AccessKit/pull/104)をマージし、mainの既存CIとv2専用CIが成功した。[V2-04](../measurements/V2-04-reference-comparison.md)でTicketの合成比較を実施した。制限行、担当者、開示項目、一覧、失効と更新の差は[ADR-062](ADR-062-one-accesskit.md)に基づくV2-05の設計事項とする。実ホスト以降の判断は変更しない。
