# REL-13　R-15 一覧の期限切れと終了処理

2026-12-22 JST。対象は統合版の本人HTTP。修正候補は `fab6247fc05946d840e3c1b82b7ced3fc5653d8d`、tree `5f241ab4d6734cfed80f589e9296e3bc5729927f`。起点は `5f5b64a`。参照ホストと試験・文書を変更した。公開API、依存、DB権限、判定基準に変更なし。

## 直前の独立再レビュー

[前回の修正](REL-13-follow-up.md)の `a6d852c..3e5a364` と後続の証跡 `5f5b64a` を、実装時の会話を引き継がないAntigravity CLI 1.6.1の `gemini-4-neon-xhigh` で再評価した。実装側はOpenAI Codex。新規4セッションのうちPATCHの期限と通知、性能判定、文書と証跡はAPPROVE。同時実行担当はREQUEST_CHANGES。R-16と文書補足は解消。R-15の元の混在上限超過は再発しなかったが、次のP2を再現したため、取りまとめはREQUEST_CHANGESとした。

[一覧Facade](../../packages/gateway/src/facade/list.ts)は選択や検査の終了後、期限切れでも `setup.finish(503)` を呼ぶ。前候補では応答が先に返り、その後に選択が終わると、参照数が0になって次の呼出しが `Request closed` で失敗した。HTTPの503だけでは終了通知の欠落が分からなかった。逆に、実タイマー発火前に単調時計だけが期限に達した場合、終了通知は届いたが、既に期限切れの一覧のために新しいDB取引が始まった。

## 修正と再現結果

[参照ホスト](../../examples/reference-host/src/ticket-detail/host.mjs)で一覧の準備完了時に1つの参照を確保し、終了処理の `finally` で返す。選択・行の検査・終了処理の間も同一要求の枠を維持する。[PGの一覧](../../examples/reference-host/src/ticket-detail/pg-host.mjs)は選択と終了の取引開始前に期限と中断を確認する。開始済みの取引では引き続き確定前にも確認する。[契約](../plan/v2-18/enforcement.md)の64件上限と詳細の拒否監査を維持した。

| 期限到達の順序 | 前候補 3e5a364 | 修正候補 fab6247 |
|---|---|---|
| 一覧の選択中にHTTPが先に503を返す | 終了通知0回、新規取引0件 | 終了通知1回、新規取引0件 |
| 選択結果を返す時に単調時計が期限に到達 | 終了通知1回、新規取引1件を取消 | 終了通知1回、新規取引0件 |

- [ホスト試験](../../examples/reference-host/test/ticket-write.test.mjs)では合成の一覧と実際のSQLite詳細を同時に待機させた。修正前は一覧の終了通知が0回で失敗。修正後は503の通知が1回。終了処理の待機中はGatewayの外で拒否処理を待つ後続63件と合わせて満枠となり、次の要求は503。終了処理が例外で終わった直後は受領証照会の本来の404に戻った。詳細の `read / error` は前後とも1件。
- [PG試験](../../packages/plan-kysely/test/ticket-http.pg.mjs)では一覧の選択、検査、ページ再照合、最終権限確認の各段階で単調時計を期限に進めた。修正前は選択と検査で各1件の期限後の取引開始を検出。修正後は4条件すべて0件。cursorと一覧の決定監査は各0件。R-15のホスト6件とこの4件が合格。
- 前回の一時試験を修正候補でも繰り返し、終了通知とPG取引を別々に確認した。使い捨てPGで最初の一覧SELECTの結果を返す直前に待機させ、実タイマーによるHTTP 503後に再開する場合と、単調時計を5秒に進める場合を比較。両方とも選択用の既存取引のCOMMIT後に新規BEGINはなく、cursorと一覧監査は各0件。別の一時試験で合成の一覧の行検査中にクライアントを切断すると、クライアントはAbortErrorとなりホストは中断を検出して `finish(503)` を1回呼んだ。

## 固定候補の回帰検証

macOS arm64、Node 26.13.0、pnpm 12.23.0。4系列の新規クローンでcommit、tree、lockを照合し、`pnpm install --offline --frozen-lockfile --ignore-scripts` を実行。pnpm-lock.yamlのSHA-256は `8f204a84995fd16e7f9aaca9df145a8256bea5908ac01673bc1ed953ad6ff896`。合成データと使い捨てPostgreSQL 17.12 UTF8を使用した。

`pnpm run test`（型、生成、依存境界を含む）と `pnpm run test:postgres` は全件合格。失敗、取消、省略は各0件。生成HTTPはGateの内数。

| AK_SEED | AK_RUNS | 通常 | 実PG | Gate | 生成HTTP | PATCH確定 |
|---|---:|---:|---:|---:|---:|---:|
| 20261203 | 2,000 | 955 | 203 | 4 | 2,000 | 52 |
| 20261220 | 500 | 955 | 203 | 4 | 2,000 | 67 |

- `pnpm run test:presidio` と `pnpm run test:ticket` が合格。実Presidioの新規起動・再起動5条件で最初の一覧と詳細はすべて200。Projectの停止時取消、Ticketの詳細・一覧・更新、停止時取消、再送と配送を確認。
- `pnpm run package:check -- --offline` は通常・候補形式でそれぞれ標準・PG付きの4構成が合格。実tarball、Web、入力7件、SBOM、NOTICEと候補照合用テンプレートを確認。候補形式の `checked.txt` は前候補とバイト一致し、SHA-256は `fda3e8c3f434c5a3b5476f06fbc9ec6c57a8ec0242fa0284ffaafa001ef41039`。
- 保証照合表、旧履歴の参照、凍結パック29件が合格。終了時に4クローンとも作業差分なし。

修正後の独立再レビュー、GitHub Actions、全変異試験、正式測定、次の公開候補の固定・再導入検査は未実施。[旧候補23a07c3の正式NO-GO](REL-13-candidate.md)と[REL-12 R-06のPO判断待ち](REL-13-R06.md)を維持する。
