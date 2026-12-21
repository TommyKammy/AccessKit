# V2-26〜V2-27　累積変更の独立レビュー（2026-12-22 JST）

**判定　要修正。** P2が2件、P3が1件。今回の差分でP0・P1の指摘はない。撤回試験の監査配送と旧記録の出典を修正し、再確認してからREL-01に進むことを推奨する。P2を残す場合は[DOC-16](../measurements/DOC-16-independent-review-plan.md)に沿って制限を明示し、POの判断を記録する。

基点はPR #106統合後の `e997cd51ee06c00a06bf88283c9eb51cd5f42267`、対象はV2-26 `a9c0916` とV2-27 `efadccff08a6836a1402bd2b6743da1fcb0b6d37`。累積240ファイル、+559 / −20,722。実装の会話履歴を引き継がない別セッションが差分と契約を照合した。実サービスでの再検証と件数の追加観測は取りまとめ側が別のコピーで行った。

## R-01　P2　撤回試験は決定監査が全件未配送でも合格する

[撤回手順41〜44行](https://github.com/TommyKammy/AccessKit/blob/efadccff08a6836a1402bd2b6743da1fcb0b6d37/docs/measurements/V2-26-cleanup.md#L41-L44)と[実PG試験366〜415行](https://github.com/TommyKammy/AccessKit/blob/efadccff08a6836a1402bd2b6743da1fcb0b6d37/packages/plan-kysely/test/ticket-write.pg.mjs#L366-L415)が対象。詳細と一覧2ページを取得してから更新中に受付を止める。[配送ヘルパー76〜78行](https://github.com/TommyKammy/AccessKit/blob/efadccff08a6836a1402bd2b6743da1fcb0b6d37/packages/plan-kysely/test/ticket-write-fixture.mjs#L76-L78)は成功outboxの `deliverSuccess` を呼ぶ。停止中の送信と再送後の空判定はこの系統だけに効く。[監査運用手順20〜29行](https://github.com/TommyKammy/AccessKit/blob/efadccff08a6836a1402bd2b6743da1fcb0b6d37/docs/plan/v2-19/db-and-audit.md#L20-L29)では、読取・一覧の決定もテナントごとに配送し、両系統の永続状態を照合する。

**再現済み。** 使い捨てPGで候補の試験を実行した後、別コピーの同じ試験に読取り専用の集計だけを追加した。停止中の成功配送直後、再起動直後、同一PATCH再送後に `ticket_decisions` を操作別に数え、同じ相関IDの `ticket_decision_delivery` がある決定数と、配送日時のある `audit_outbox` の件数を照合した。

| 観測点 | 詳細の決定 | 一覧の決定 | 配送試行ありの決定 | 配送済み成功outbox |
|---|---:|---:|---:|---:|
| HTTP停止中 | 1 | 2 | 0 | 1 |
| 再起動直後 | 1 | 2 | 0 | 1 |
| 再開後の照会・再送を完了 | 2 | 4 | 0 | 1 |

試験は合格した。決定の記録は残っており、実運用での消失や配送機能の故障は確認していない。撤回を通じた配送継続の証拠が不足している。

**再確認条件**　停止時に詳細1件・一覧2件の操作と相関IDを確定し、HTTP停止中に対象テナントの `deliverDecision` で照合する。再起動・再送後は既存分と新規分を区別し、両系統の受信ID、配送済み・保留・試行・リースをDBと照合する。この正常系で既存分が再配送されず、決定配送を省いた場合は試験が失敗することを確認する。障害時には同じイベントIDで再送し得る。

## R-02　P2　修正前のレビューが修正後のCIを証拠にしている

[旧レビューのC-01、58行](https://github.com/TommyKammy/AccessKit/blob/efadccff08a6836a1402bd2b6743da1fcb0b6d37/docs/review/V2-04-08-1363edd.md#L58)は、一覧・PATCHの実Presidio試験の呼出しがないと報告している。[対象候補1363eddの44〜49行](https://github.com/TommyKammy/AccessKit/blob/1363edda36c66e79cf813571f35aafd2dc4897ef/.github/workflows/reference-comparison.yml#L44-L49)は詳細で終わる。V2-27で固定した[撤去直前e997cd5の52〜55行](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/.github/workflows/reference-comparison.yml#L52-L55)には両方の呼出しがある。ローカルで両版のGit blobを比較した。

[詳細30行](https://github.com/TommyKammy/AccessKit/blob/efadccff08a6836a1402bd2b6743da1fcb0b6d37/docs/measurements/V2-06-ticket-detail.md#L30)、[一覧35行](https://github.com/TommyKammy/AccessKit/blob/efadccff08a6836a1402bd2b6743da1fcb0b6d37/docs/measurements/V2-07-ticket-list.md#L35)、[更新47行](https://github.com/TommyKammy/AccessKit/blob/efadccff08a6836a1402bd2b6743da1fcb0b6d37/docs/measurements/V2-08-ticket-write.md#L47)の実行スクリプトにも後の互換ラッパーを指すリンクがある。パスと行番号が有効でも、当時の試験内容を追えない。[移行表50行](https://github.com/TommyKammy/AccessKit/blob/efadccff08a6836a1402bd2b6743da1fcb0b6d37/docs/plan/v2-10/migration-map.md#L50)の版・出典保存に関わる。

**再確認条件**　過去の指摘・測定を裏付けるリンクは各候補のSHAと当時のパス・該当行に固定する。撤去直前の保存先と修正後の確認先は用途を明記する。C-01から当時の呼出し欠落、各測定から当時の試験本体を追えることを確認する。

## C-01　P3　復元先に測定ディレクトリがない

[保留資料20行](https://github.com/TommyKammy/AccessKit/blob/efadccff08a6836a1402bd2b6743da1fcb0b6d37/docs/plan/v2-13/deferred-mcp.md#L20)は復元した `v2/` 起点で `docs/measurements/` を案内する。基点から残る記述で、`git ls-tree --name-only e35bfe8:v2/docs` の結果は adr、background、plan、security の4件。復元する旧ADRと、現行ルートの[測定記録](../measurements/)・[履歴索引](../history/README.md)を分けて案内し、固定コミットから到達できる範囲を明記する。旧原票の追加は不要。

## 確認範囲と限界

- 独立担当は旧入口の参照元、CIの6ジョブと集約、旧ADRの出典を確認。別コピーで履歴・保証照合、凍結29件、履歴のない展開先での固定lock導入、通常・追加seed各919件、標準梱包13件・25 bundle・Web 9単位が合格。
- 取りまとめ側はmacOS arm64、Node 26.13.0、pnpm 12.23.0でオフライン固定導入（依存スクリプト無効）。ビルド・生成照合、通常と追加seed（20261203、20261220）で各919件、使い捨てPG 17.12で各179件とGate各4件が合格。生成HTTP各2,000件で確定更新52件・67件。旧試験再現は33件合格。
- 実Presidioは起動・再起動5条件で初回の一覧・詳細とも200。検出、Project、Ticketの詳細・一覧・更新が合格。通常とTicket実PGの配布検査は各13梱包・25 bundle・Web 9単位が合格。
- 製品パッケージのsrcと依存lockに差分なし。旧入口は冒頭コメントと相対importの調整を除き移設前と一致。候補のMarkdown 236件（凍結パック・PoCを除く）で相対参照1,555件と固定Git参照104件の対象、行指定66件の範囲、見出し3件を照合した。すべての参照先の意味を自動で検証するものではない。
- GitHub Actions・夜間実行、欠陥注入一式、外部依存の再照会、性能再計測、実ホスト観測、切替・公開は実施していない。製品全体の再審査、リリース判定、PO受入は含まない。
