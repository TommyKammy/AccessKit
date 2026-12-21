# V2-04　Ticket参照比較（2026-12-21 JST）

[ADR-061の段階2](../adr/ADR-061-staged-v2-integration.md)の合成比較を実施した。**正常19件は両側それぞれの期待表に合致した。両側の比較では一致9件、差分10件。** 現行のv2例をそのままv1の強制経路へ移すと、制限行の拒否を維持できない。V2-05でまず拒否条件と権限の確定主体を決める。製品の強制経路、契約、依存、公開対象は変更していない。

## 比較の起点と方法

[PR #104](https://github.com/TommyKammy/AccessKit/pull/104)のマージ [30c28f1](https://github.com/TommyKammy/AccessKit/commit/30c28f12d4eab028107ff5a0336305cbb803cca6) とレビュー対象 [3ffe772](https://github.com/TommyKammy/AccessKit/commit/3ffe77219425eb8dd236f62bd2b4f41276e78285) のGit treeは同一。マージ後の[既存CI](https://github.com/TommyKammy/AccessKit/actions/runs/50711792563)と[v2 CI](https://github.com/TommyKammy/AccessKit/actions/runs/50711792559)は全5ジョブ成功。今回の[比較用CI](https://github.com/TommyKammy/AccessKit/blob/93af48dc21e5381c8bd1bd279fc294cb6d81b356/.github/workflows/reference-comparison.yml#L44-L45)は別ジョブを持つ独立workflowで、上記5ジョブに含めない。

- [期待表](https://github.com/TommyKammy/AccessKit/blob/93af48dc21e5381c8bd1bd279fc294cb6d81b356/comparison/v2-04/cases.mjs)は両実装から独立。テナント内に本人担当の通常行2件、他担当の通常行1件、本人担当の制限行1件、別テナントに1件を置く。存在しない行も照合する。v1の所有者をv2の担当者、優先度2をmediumに対応させた。これは合成試験用の仮定。v1の制限フラグはv2に対応列がなく、v2固有の項目には固定値を使う。
- [v1側](https://github.com/TommyKammy/AccessKit/blob/93af48dc21e5381c8bd1bd279fc294cb6d81b356/comparison/v2-04/legacy.mjs)は区間ごとに一時SQLiteとループバックの参照ホストを開く。Gatewayの詳細・更新は署名済みトークン、一覧はホスト発行のセッションを使う。v1のディレクトリから同じ主体・所属・役割を取り、v2のagentには読取・更新scopeを与える。発行時の権限版をJWTの識別子に対応付け、`isCurrent`で照合する。役割取消区間では両側の資格情報を発行した後、同じディレクトリで権限版を進める。
- [比較側](https://github.com/TommyKammy/AccessKit/blob/93af48dc21e5381c8bd1bd279fc294cb6d81b356/comparison/v2-04/compare.mjs)は要求ごとにSQLite全行とPGの対応列、コメント、監査を検査し、先にPGの`REPEATABLE READ READ ONLY`スナップショットを固定する。単独実行の一時DBで前後の状態と権限版を再確認する。異種DB間の分散トランザクションを仮定しない。v2は[読取専用評価](https://github.com/TommyKammy/AccessKit/blob/93af48dc21e5381c8bd1bd279fc294cb6d81b356/v2/scripts/shadow-ticket.ts)のみ。PATCHは更新前の入力・版・認可まで。動的な受領証・cursor・応答はv1だけが作る。v2が算出する次ページ位置は比較にのみ使う。
- 既存サーバーの受付数を操作別に数え、ShadowWindowの終了値と照合する。比較前に退避したv1の実HTTP応答とラッパーの返却値をstatus、headers、本文全バイトで比較する。v1の成功本文、エラー形式、ETag、cursor形状とv2の保護済み本文は別の期待値でも照合する。比較ログは集計だけを出力する。

## 正常区間

各区間で操作別カウンターは0から開始し、終了値が分母。再送・配送は区間を閉じてから行う。一致は許否と、両方が許可した読取での投影比較を指す。拒否の理由やHTTP表現、更新後の保証が一致したことまでは示さない。

| 区間 | 操作 | 分母 | 一致 | 差分 | 差分の内訳 |
|---|---|---:|---:|---:|---|
| normal | 詳細 | 6 | 2 | 4 | 本人担当の通常行2件で投影差、他担当と制限行で許否が逆方向に各1件 |
| normal | 一覧 | 2 | 0 | 2 | 先頭1件と全件取得の両方で行集合が異なる |
| normal | PATCH | 7 | 5 | 2 | 制限行と状態の入力範囲でv2だけが許可 |
| otherOwner | PATCH | 1 | 0 | 1 | 他担当をv1だけが許可 |
| revoked | 詳細 | 1 | 1 | 0 | 両側で拒否 |
| revoked | 一覧 | 1 | 0 | 1 | v1は200で空の一覧、v2は旧資格情報を拒否 |
| revoked | PATCH | 1 | 1 | 0 | 両側で拒否 |
| **計** | | **19** | **9** | **10** | **許否6件、両側許可時の投影・ページ4件** |

各正常区間で欠測、未完了、評価エラー、記録失敗、応答bytesの変化、追加業務更新、追加監査はすべて0件。許可されたPATCHは2件。v1でそれぞれ業務行1件が1版進み、受領証1件とそれに対応するoutbox 1件を確認した。拒否・競合で追加はなく、PGの行と監査は不変だった。

## 差の意味とV2-05の判断事項

| 論点 | 確認した挙動 | 統合契約に残す課題 |
|---|---|---|
| 行の認可 | v1のagentは同一テナントの制限行を拒否する。v2の例は本人担当を許可する。別テナントと不存在は両側が拒否 | mandatory denyを保持し、担当者条件の適用範囲を決める。所有と担当の同一視を製品へ持ち込まない |
| 項目 | 共通は識別子・件名・状態。v1のみ`internalNote`。v2のみテナント、担当者、優先度、説明、マスク済みメール、版、コメントの7項目。共通項目の値の差は0 | 内部メモの扱いと追加開示を項目ごとに決める。名称変換だけでは一致しない |
| 一覧 | v1はID昇順、v2は作成日時とIDの降順。上限1で先頭行とcursorが異なる。上限10で両側3件、各側だけの行が1件ずつ、共通2件の位置が異なる。終端でv1はcursor省略、v2はnull | 絞込み後のLIMITと順序を決める。v1の主体・テナント・条件・権限版への束縛を保持する。v2の位置情報と相互交換しない |
| 失効 | v1は現在の役割で再判定し詳細・更新は404。v2は発行時の版と異なるため認証後の鮮度確認で拒否。空一覧と拒否のどちらもデータ開示は0 | ホストの権限確定と確定直前の再確認、失効時の外部応答を規定する |
| 更新 | 状態変更は双方許可。版違いはv1が409、内部メモの変更は400、v2はどちらも拒否。`in_progress`はv1で400、v2で許可 | 状態の語彙、禁止項目、版競合と拒否の区別を定義する。v2の許可をコミット成功に数えない |

## 障害区間と停止

`faults`の分母は詳細・一覧・PATCHが各1件。詳細で評価例外、一覧で記録失敗、PATCHで照合に必要な権限版の欠落を注入した。評価エラー2件、欠測1件（記録失敗1件を含む）、未完了0件。3件とも一致に算入しない。v1は各200で応答し、PATCHは1回だけ確定した。比較を止めた同一ホストで、さらに詳細・一覧・別行のPATCHを各1件処理した。再起動なしで更新と監査が継続した。

正常・障害・停止の計4件の確定済み操作をそれぞれ再送し、元の受領証と同一で行・受領証・監査の追加がないことを確認した。一時sinkへの配送は計4件で、各バッチの次の取得は0件。

## 別試験と適用外

- **v1**　[一覧とcursorの束縛](https://github.com/TommyKammy/AccessKit/blob/93af48dc21e5381c8bd1bd279fc294cb6d81b356/examples/reference-host/test/cursor.test.mjs)、受領証・監査の保存失敗時の503と全取消、再送、配送失敗後の再試行、Gatewayの経路と応答確定、入力・出力DLPは既存試験で確認した。比較でv1の入口を変更していない。
- **v2**　本人と代理の権限の積、配列要素の投影、代理MCP、PGでの行集合317件、更新と監査の同一取引、項目拒否の監査だけの確定、DLP・監査障害時のロールバックを独立に検証した。v1の業務操作の受領証とv2の監査配送の再送は別の保証。代理実行をv1で有効にしていない。
- **DLP**　比較では説明を空、コメントを空配列とし、外部呼出し0件。実Presidioで起動直後の初回一覧200を確認した。別の[障害注入試験](https://github.com/TommyKammy/AccessKit/blob/93af48dc21e5381c8bd1bd279fc294cb6d81b356/v2/test/gate/d07-routes.ts)で必須経路の原文返却0バイトと特権HTTPのDLP呼出し0件を確認した。言語別試験の説明・公開コメント合計は下表。`raw`は期待した文字列が残った件数で、検出漏れと重複し得る。過検出は余分な検出範囲の数。日本語・混在文の提供保留を継続する。

| 言語 | 正解 | 検出漏れ | 過検出 | raw | 処理失敗・省略 |
|---|---:|---:|---:|---:|---:|
| 英語 | 80 | 0 | 84 | 0 | 0 |
| 日本語 | 38 | 40 | 22 | 20 | 0 |
| 混在 | 60 | 20 | 56 | 10 | 0 |

v2のHTTP入口を通した応答全体、実ホストでの並行更新、異なるロール全般、非空の自由記述、委任・配列のv1との同等性は比較対象外。実ホストと期間は別途指定。二重強制、切替、公開は行わない。[ADR-002](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/adr/ADR-002-pause-performance-tuning.md)により性能追求は保留中。移設前のG3超過とNO-GOは維持し、今回の比較ではWeek 6を再判定していない。

## 再現手順と実行結果

macOS arm64、pnpm 12.23.0。両側のlockfileを固定し、空の展開先でも次の順に実行した。依存キャッシュを利用した。比較プロセスはv1のSQLite要件に合わせてNode 26.13.0。v2単独の検証はNode 22.12.0。比較時は新規Composeプロジェクト、マーカー検査済みPostgreSQL 16、一時SQLiteを使い、終了時に破棄する。

```bash
# Node 22.12.0
(cd v2 && pnpm install --offline --frozen-lockfile --ignore-scripts && pnpm run build)
# Node 26.13.0
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm run build
bash comparison/v2-04/run.sh
```

| 実行場所 | 追加の検証 | 結果 |
|---|---|---|
| ルート | `AK_SEED=20261203 AK_RUNS=2000 pnpm test`、同条件の`pnpm run test:postgres` | 759件、使い捨てPG 17で91件合格。省略0 |
| v2 | `pnpm run typecheck`、`AK_SEED=20261220 AK_RUNS=500 pnpm run test:unit`、`pnpm run package:check` | 型・境界、単体123件、Node・workerd合格。単体集計の省略1件は実PGで実施 |
| v2 | `AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000 pnpm exec tsx scripts/with-fixtures.ts test:live test:gate` | 結合24件、Gate 7件合格。省略0。負のGateは固定58件、生成2,000件 |

v2の候補入力とlockfileのハッシュは[V2-03](V2-03-workspace.md)から不変。比較の試験コードは両workspaceの外に置き、既存の2系統のCIを単独でも実行できる状態に保った。
