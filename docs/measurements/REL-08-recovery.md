# REL-08　部分反映の照合と監査配送の復旧

2026-12-22 JST。REL-07（`b45f10f`）を基に[復旧手順](../plan/rel-08/recovery.md)と[読み取り専用の照合処理](../../scripts/reconcile-preview.mjs)を追加した。製品、公開契約、許可リスト、依存、審査値の変更はない。

## 中断時の演習

Git tree `79e9fbdf84ac33121003d74edc8717316d8c0dab` を別のクリーンなローカルチェックアウトに置き、[公開手順第2節](../plan/rel-07/publication.md)を実行。両構成の照合結果は下記の候補検査と一致した。原本とは別の作業場所で `node scripts/reconcile-preview.mjs "$out" --template` から観測表を作り、標準構成のtarballのコピーで取得物を模擬した。下表は `node scripts/reconcile-preview.mjs "$out" "$caseDir"` の結果。

| 観測条件 | 件数 | 終了コードと判断 |
|---|---:|---|
| 全件不明、先頭反映後の2件目の応答喪失、最終1件の取得物欠落 | 3 | 2、unknown |
| 先頭のみ一致、2件目の未反映確認、残り未着手 | 1 | 2、incomplete |
| 2件目未反映で3件目が一致、同サイズの1バイト変更、タグの指す版の相違 | 3 | 2、incident |
| 余分な取得物、原本の複製で入力ハッシュ一覧・照合結果・コミット記録を個別に変更 | 4 | 1、照合不能 |
| 全件一致、変更を戻した複製で再照合 | 2 | 0、matched |

順序違反の初回演習では、演習用の集計が先頭の連続部分だけを一致件数としたため停止した。照合処理は1件目と3件目の両方を一致と記録し、順序違反を検出していた。集計で一致した名前と順序違反を別々に確認し、全13ケースを再実行した。手順にも件数から再開点を決めない旨を追記した。[自動試験4件](../../test/scripts/reconcile-preview.test.mjs)では候補の取り違え、観測行の欠落・重複、宛先違い、シンボリックリンク等も確認した。

## 回帰と配送

macOS arm64、Node 26.13.0、pnpm 12.23.0、TypeScript 6.0.3、使い捨てPostgreSQL 17.12 UTF8。照合処理と試験を含むGit tree `7ef7fa6ddea34851703768e0ea5843289cd925a2` を系列別に展開し、`pnpm install --offline --frozen-lockfile --ignore-scripts` から実行した。

| AK_SEED / AK_RUNS | pnpm run test | pnpm run test:postgres | 同コマンドのGate | 生成HTTP | 更新確定 |
|---|---:|---:|---:|---:|---:|
| 20261203 / 2,000 | 940 | 179 | 4 | 2,000 | 52 |
| 20261220 / 500 | 940 | 179 | 4 | 2,000 | 67 |

失敗・取消・省略は各0件。生成HTTPはGateの内数。

- [I06・INV-14/15](../plan/v2-22/guarantees.md)に関する[実DB試験](../../packages/plan-kysely/test/ticket-write.pg.mjs)で、COMMIT応答喪失と再送、受信後の応答喪失と重複排除、決定の再試行、成功配送の最終失敗、配送起動時の検査と復旧を確認。両seedで[5経路の停止、進行中の更新、cursor無効化、停止中の配送と再開](V2-26-cleanup.md)も合格。
- `pnpm run test:presidio`、`pnpm run test:ticket` を他の重い試験と分けて実行。新規起動、両サービス再起動2回、Analyzer単独、Anonymizer単独で初回Contactページは順に160、146、157、144、139 ms。初回のTicket一覧・詳細は全条件で200。Project・Ticketの検出と停止時の取消、Ticketの再送と配送も合格。
- `pnpm run build`、型・生成・境界検査に合格。`pnpm run sbom:workspace` の59コンポーネントと依存グラフはREL-02と一致。履歴、保証照合表、凍結29件を確認した。
- `pnpm run package:check -- --offline` に候補指定の有無とPG指定の有無を組み合わせ、計4構成で実行。`node scripts/check-distribution.mjs` で通常・候補をそれぞれ照合した。通常の13梱包と3つのlockは[REL-02](REL-02-boundaries.md)、候補の同16件とSBOM・NOTICEは[REL-07](REL-07-preflight.md)と一致した。

## 残る確認

実レジストリの状態、公開担当者の権限、実際の受信先や複数ホストでの復旧は検証していない。外部通知、公開、GitHub Actions、独立レビュー、正式性能試験は行っていない。[非公開窓口](../../SECURITY.md)は未開設。照合成功だけで公開・再開を承認しない。[REL-09以降](../plan/first-release.md)で候補と依存を固定して判定用の証跡を揃える。
