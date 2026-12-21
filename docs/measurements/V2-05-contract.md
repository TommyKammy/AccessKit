# V2-05　統合契約案の検証（2026-12-21 JST）

[ADR-063](../adr/ADR-063-integrated-ticket-contract.md)は検証時点で提案段階。2026-12-21にPOが提案どおり採択した。[V2-04](V2-04-reference-comparison.md)のローカルコミット`93af48d`を基点とした。`main`のマージ済み基点は`30c28f1`。実行環境はmacOS arm64、pnpm 12.23.0、既存側はNode 26.13.0、v2はNode 22.12.0。各workspaceで`pnpm install --ignore-scripts --frozen-lockfile --offline`を実行した。

## 何を確認したか

[契約試験](https://github.com/TommyKammy/AccessKit/blob/3ff841fe61f0a304736687cdfad99e08eeef790e/test/contracts/v2-05-ticket.test.mjs)で[合成catalog](https://github.com/TommyKammy/AccessKit/blob/3ff841fe61f0a304736687cdfad99e08eeef790e/docs/plan/v2-05/catalog.example.json)と[ポリシー](https://github.com/TommyKammy/AccessKit/blob/3ff841fe61f0a304736687cdfad99e08eeef790e/docs/plan/v2-05/policy.example.json)を参照ホストの既存ローダーからコンパイルし、実際のCASL providerと既存の公開APIを使った。以下の7件をルートの`pnpm test`にも含めた。

| 検査 | 件数 | 結果 |
|---|---:|---|
| read・updateで担当と所有を区別し、必須拒否・別テナント・属性欠落・型違反を確認 | 2 | 所有者が別人でも本人担当なら許可、所有者でも他担当なら拒否。制限行は担当によらず必須拒否 |
| read・updateの主体条件 | 2 | 本人・所属の無効化、権限版不一致、権限なし、別ロール、serviceで許可なし |
| 一覧計画 | 1 | テナント・担当者条件・必須拒否・必要属性・開示項目を確認。旧権限版は拒否 |
| 開示 | 1 | 3項目を投影し、未登録の項目を含むDTOを拒否 |
| 更新 | 1 | read許可の流用、空の変更、未許可キーを拒否。既存の業務規則で追加状態と件名上限超過を拒否 |

**確認できたのは`strict/1`での条件の表現と既存部品の振る舞いまで。** 提案の適用には独立した担当・制限属性と、scope、権限版、監査を供給できるホストが必要。属性のない既存DBをこのfixtureで動かせるとは判定していない。

## 回帰検証

| 場所 | コマンド | 結果 |
|---|---|---|
| ルート | `node --test test/contracts/v2-05-ticket.test.mjs` | 新規7件合格 |
| ルート | `AK_SEED=20261203 AK_RUNS=2000 pnpm test` | 型・生成物・境界、新規7件を含む766件合格、skip 0 |
| ルート | `AK_SEED=20261203 AK_RUNS=2000 pnpm run test:postgres` | 使い捨てPG 17で91件合格、skip 0 |
| ルート | `bash comparison/v2-04/run.sh` | 正常19件で一致9件、差分10件を再現。障害3件と停止後3件を別に確認 |
| v2 | `pnpm run typecheck`、`AK_SEED=20261220 AK_RUNS=500 pnpm run test:unit`、`pnpm run package:check` | 型・境界、単体123件、Node・workerdの利用側検査に合格。単体集計の省略1件は結合で実施 |
| v2 | `python3 -B -m unittest discover -s test/scripts -p 'test_*.py'`、`pnpm run test:startup:matrix` | 準備確認5件合格。実Presidioの起動・再起動5条件で各初回200 |
| v2 | `AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000 pnpm exec tsx scripts/with-fixtures.ts test:live test:gate` | 使い捨てPG 16と実Presidio。結合24件、Gate 7件、skip 0。行集合317件、固定58件、生成2,000件 |
| 凍結パック | `shasum -a 256 -c MANIFEST.sha256` | 29件一致 |

試験は合成データのみ。製品実装、公開API、依存、lockfile、CI設定は変更していない。V2-04の再実行は変更前の比較結果の再現性を検査している。[新契約の期待表](../plan/v2-05/ticket-contract.md)に対する実HTTP・DB・配送の一貫検証はV2-06以降で行う。実ホストと期間の指定、二重強制、切替、公開は別判断。[ADR-002](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/adr/ADR-002-pause-performance-tuning.md)の性能保留、移設前のG3未達とNO-GO、日本語・混在文の提供保留を維持する。
