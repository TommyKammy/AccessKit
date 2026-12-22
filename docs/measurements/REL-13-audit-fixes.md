# REL-13　詳細取得の決定監査に関する修正

2026-12-22 JST。[候補23a07c3の追加レビュー](REL-13-review.md)のR-08・R-09に対応した。起点は証跡を含む `cd83330`。以下は修正担当によるローカル回帰。対象は非公開の参照ホスト、回帰試験と[Ticketの実装契約](../plan/v2-05/ticket-contract.md)。製品13単位の公開API、依存、DBの権限とDDLに変更はない。

## R-08　確定前に取り消した許可の扱い

[PostgreSQLの詳細取得](../../examples/reference-host/src/ticket-detail/pg-host.mjs)は、許可を挿入した後の再確認で最新性を失うと、許可の取引を取り消す。専用の例外が取引処理から戻った場合に限り、同じテナントと相関IDを使って別取引に `read / error` を1件だけ記録する。呼出し元が開始した取引ではホスト自身が取消を確認できないため、起動時に拒否する。

[SQLite](../../examples/reference-host/src/ticket-detail/store.mjs)では、許可の挿入後に期限や中断状態が変わったとき、明示的な取消に成功してから単独のINSERTで失敗を記録する。両DBとも[同一要求の記録処理](../../examples/reference-host/src/ticket-detail/host.mjs)を共有し、拒否処理からの重複記録を防ぐ。

- 許可の挿入自体が失敗した場合、取消や確定が確認できない場合は2件目を挿入しない。確定応答を失った場合は許可が既に残っていることがある。取消確認後の失敗記録まで保存できなければ監査が残らない。対象本文は返さない。
- 取消と失敗記録は別取引であり、その間のプロセス停止をまたいだ永続化は保証しない。通常の許可、一覧、更新、受領証の取引には追加の書込みを行わない。

## R-09　401の分類と配送

認証を通過した後、詳細の検査中に資格が失効・期限切れとなった場合の401はSQLiteの既存の期待値に合わせて `error` とした。対象の開示拒否による404は `deny`。両DBが同じ分類関数を使い、決定監査からの配送でも分類を保持する。入口で認証できなかった場合は詳細の決定記録を追加しない。

## 回帰確認

macOS arm64、Node 26.13.0、pnpm 12.23.0。オフラインで `pnpm install --offline --frozen-lockfile --ignore-scripts` と `pnpm run build` を実行。合成の本人資格・データ、使い捨てのPostgreSQL 17.12 UTF8と固定した実Presidioを使用した。

- 最初に追加した10件は修正前に9件失敗。確定応答喪失時の二重記録防止は修正前も合格していた。取消応答喪失、外側の取引、両DBの配送を加え、修正後に計14件合格。以下の通常・PG試験の内数。
- [PGの詳細試験](../../packages/plan-kysely/test/ticket-http.pg.mjs)で行版、所属、資格失効、資格期限、要求期限の各変化を確認。許可挿入、取消、失敗挿入、確定の順序を追い、別接続で監査1件と応答の相関IDの一致を確認した。取消・確定の応答喪失と失敗記録の保存不能も確認した。
- [SQLiteの詳細試験](../../examples/reference-host/test/ticket-detail.test.mjs)で許可挿入後の期限超過、[両DB共通試験](../../test/integration/write-cases.mjs)で401のイベントIDと `read / error` の1件配送、次回の空キューを確認した。
- 別途、製品ツリー外の一時スクリプトを `node packages/plan-kysely/test/run-postgres.mjs --run` で実行。共通処理を使うProjectでも行の変更時に503、同じ相関IDの `error` 1件となり、マスク・除外・拒否項目の列がすべて空だった。

各設定で `pnpm run test` と `pnpm run test:postgres` を実行した。失敗・取消・省略は各0件。生成HTTPはGateの内数。

| AK_SEED | AK_RUNS | 通常 | 実PG | Gate | 生成HTTP | PATCH確定 |
|---|---:|---:|---:|---:|---:|---:|
| 20261203 | 2,000 | 942 | 191 | 4 | 2,000 | 52 |
| 20261220 | 500 | 942 | 191 | 4 | 2,000 | 67 |

`pnpm run test:presidio` と `pnpm run test:ticket` は合格。新規起動、両サービス再起動2回、Analyzer単独、Anonymizer単独の各条件で初回の一覧・詳細ともに200。Projectのマスク・更新取消、Ticketの検査停止時取消・再起動後の受領証再送と配送も確認した。

通常試験と配布検査には、同じ実装・試験差分を適用した別のクローンを使った。`pnpm run package:check -- --offline` を通常と候補形式（`--candidate`）の各標準・PG付き（`--ticket-postgres`）で実行した。4構成が合格し、`node scripts/check-distribution.mjs` で各組を照合した。候補形式の梱包・利用側lockの一覧と配布用SBOMは[REL-13の照合値](REL-13-archives.md)と一致した。保証照合表、旧履歴の参照、凍結パック29件も合格した。

## 判定の範囲

新しい公開候補の固定、GitHub Actions、性能の再測定、公開は実施していない。[REL-12 R-06の証拠不足](REL-13-R06.md)、[候補23a07c3の性能NO-GO](REL-13-candidate.md)と追加最適化の保留を維持する。梱包の一致を理由に旧候補の合格結果を別コミットの公開判断へ流用しない。

## 3370942 の独立再レビュー

2026-12-22 JST。OpenAI Codexが実装した `cd83330..33709422b745ffde81685e4f0fc98673a1aa5dc4` の10ファイルを、REL-13で指摘したClaude Code（`claude-opus-5-6`）が同じ独立セッションで確認した。実装会話は共有していない。**R-08（P2）・R-09（P3）は解消。差分に起因する新規指摘は0件。**

- 独立担当は固定クローンでオフライン凍結導入と通常試験を実行し、seed 20261203、2,000回設定で942件合格。取りまとめ担当は別クローンでseed 20261220、500回設定で942件合格。各失敗・取消・省略0件。
- 独立担当はKysely 0.29.9の取引処理、両DBの分類と配送、Projectの共用処理を確認。補足で旧PGログの追加12件と一時スクリプトを照合した。旧ログにcommitの記載はなく、取りまとめ担当が試験時のパッチと実装・試験差分の一致を確認した。独立担当は実PG・実Presidioを実行していない。
- 確認済みの取消と失敗記録の間で停止した場合の欠落、確定結果が不明な場合の制限は残る。独立担当が指摘したProjectの常設試験の不足には、次の差分で対応した。

## c65c351 のProject回帰

[常設試験](../../packages/plan-kysely/test/project.pg.mjs)を実PGの通常の探索対象に加えた。参照ホスト、DDL、依存や製品に変更はない。使い捨てDBの専用ロールと合成データを用い、許可の挿入にPGが応答してから別接続で対象をアーカイブする。行版が1から2へ進み、許可挿入、取消、失敗挿入、確定の順となることを確認する。503は対象本文とETagを含まない。別接続で見える決定は、元の行版・テナント・相関IDに対する `read / error` 1件だけで、マスク・除外・拒否の項目列はすべて空になる。

修正前の `cd83330` に試験だけを適用すると、許可の取消で終わり、失敗挿入と確定がないため失敗した。修正後は既存の分類変更試験と合わせて2件合格。単独で確認するときは[開発ガイド](../README.md)に従い、専用のPGイメージを用意してビルド後に次を実行する。

```bash
node packages/plan-kysely/test/run-postgres.mjs --run --test packages/plan-kysely/test/project.pg.mjs
```

全体回帰は試験追加コミット `c65c351b019527bf0da5605431ea6fbda87e811e`、tree `e4e12653c828e8a0149859906ae8b4c70d8e97fb`、lockのGit blob `70b29640edaa42d8cde58fe59d1bd1e0735fd513` を固定した。macOS arm64、Node 26.13.0、pnpm 12.23.0。系列ごとに新しいクローンでオフライン凍結導入し、実行前後に作業差分なしを確認した。

| AK_SEED | AK_RUNS | 通常 | 実PG 17.12 | Gate | 生成HTTP | PATCH確定 |
|---|---:|---:|---:|---:|---:|---:|
| 20261203 | 2,000 | 942 | 192 | 4 | 2,000 | 52 |
| 20261220 | 500 | 942 | 192 | 4 | 2,000 | 67 |

`pnpm run test` と `pnpm run test:postgres` は各設定で失敗・取消・省略0件。常設化した1件は実PG 192件に、生成HTTPはGateに含む。実PG・Gateの記録には冒頭に設定とcommit・tree・lockを含めた。原本はリポジトリ外で保管し、SHA-256を記す。

- 20261203　`21e8fdd8ede9912aba7ca4fd330a5ba92adddaef1c17231b1634ad51152e2cd1`
- 20261220　`cc01889ddc848fae001edd055e76ab2b2d58ca1fb73665b08f6e8da5bae78b6e`

`pnpm run test:presidio` と `pnpm run test:ticket` は合格。起動・再起動5条件で初回の一覧と詳細はすべて200。実PresidioでProjectの検出と更新取消、Ticketの詳細・一覧・更新・停止復旧も確認した。通常梱包の標準とPG付きで `pnpm run package:check` をオフライン実行し、配布照合、利用側、Web、SBOMとNOTICEの一致を確認した。今回は公開用の候補形式の再梱包と常設試験の独立再レビューを実施していない。
