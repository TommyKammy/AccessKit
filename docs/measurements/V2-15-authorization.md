# V2-15　認可と一覧SQLの照合（2026-12-21 JST）

V2-14の `7cef441` を基点に、[本人HTTPの認可処理](../plan/v2-15/authorization.md)を統合した。対象はルートの `strict/1`。公開API、ポリシー、catalog、DB定義、依存とlockfileは変更していない。以下はローカルの合成データでの結果である。

## 1. 実体判定とSQL

[Ticketの比較試験](../../packages/plan-kysely/test/ticket-authorization.pg.mjs)では2テナント、担当者3通り、制限区分3通り、所有者3通り、状態3通りの直積162行に、fast-checkの生成行を加えた。NULLを含む。比較専用テーブルは使い捨てDB内に作成し、RLSがSQL側のテナント条件の誤りを隠さないよう全行を比較した。HTTP試験では別途RLSを強制したアプリケーションロールを使用した。

期待値はDBの生の列から手書きで求め、ポリシー、生成物、列対応、SQL判定を参照しない。実体側ではホストと同じ列対応で `attributesOf` を通し、`authorize` の許可項目・拒否理由・エラーを行ごとに比較した。計画側では `planAccess` と `whereOf` で取得した全IDと、`pageOf` で境界以降の2件を比較した。

| seed | 固定＋生成 | 標準readの許可 | 標準updateの許可 | 項目別readの許可 | 不一致 |
|---|---:|---:|---:|---:|---:|
| 20261203 | 162＋2,000 | 260 | 260 | 141 | 0 |
| 20261220 | 162＋500 | 58 | 58 | 27 | 0 |

各seedの3列は同じ行集合に別の操作・ポリシーを適用した結果。標準の行判定には[Ticketの規則](../../examples/reference-host/config/ticket-policy.json)を使用した。更新の許可数はホストのscopeや取引を適用する前の行数を示す。項目別readは試験用で、担当者に `id`、未完了または解決済みなら `title`、本人所有なら `status` を加える。制限行は必須拒否が優先し、候補に必要な属性のNULLはエラーとし一覧にも出さない。一部の行だけが開示できる `status` での絞込みは拒否された。

## 2. 不変条件と追加試験

| 対応 | 結果 |
|---|---|
| INV-01〜08、A01〜07・A09〜11 | [認可契約](../../test/contracts/v2-15-authorization.test.mjs)で主体の形式と上限、古い権限版、テナント、所属、種別、providerの変更・失敗を確認。必須拒否が一致したときのgrant照合は0回。旧演算子、未知属性、項目指定の拒否規則、上限外の変更項目を登録できない |
| INV-05・12、I02・04 | 実PGの照合に加え、条件値のバインド、必須列対応がない場合の取得0件、未知の列対応・古い計画からSQLを適用できないことを確認 |
| INV-11・12、I10 | [実HTTPとPG](../../packages/plan-kysely/test/ticket-http.pg.mjs)で検査中に別接続から所属または担当を変更し元に戻した。詳細は404、一覧は所属変更で403、行変更で503。許可監査・新規cursorは0件。新しい要求で再取得できた |
| INV-08・11・13・15、I03・05・06 | [SQLiteとPGの共通試験](../../integration/ticket/write-cases.mjs)でPATCH中に書込権限を戻しても旧判定は404。行の変更、受領証、成功outboxはいずれも0件。新しい要求では1回だけ確定した。変更可能・不可の項目が混在した要求は拒否監査1件だけを残し、許可した状態だけの更新は成功した |

## 3. 実行記録

macOS arm64、Node 26.13.0、pnpm 12.23.0、PostgreSQL 17.12。ルートのlockfileのSHA-256は `c0a56885e55ef7049e170bc0552808f83f41d439d7e48caebbeed61b621759b7`。実装・試験をステージし、`git archive` で `v2/` を除いた一時コピーに展開して先頭4行を実行した。

| コマンド・手順 | 結果 |
|---|---|
| `pnpm install --offline --frozen-lockfile --ignore-scripts` | 成功 |
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test` | 型・生成・依存境界を確認。857件合格、省略0 |
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test:postgres` | 165件合格、省略0。第1節の通常seedを含む |
| `pnpm run package:check` | 14 tarball、利用側の型・実行、26 bundle合格。coreの認可bundleはgzip 10,523 bytes、上限20,480 bytes、外部実行依存0 |
| `AK_SEED=20261220 AK_RUNS=500 pnpm run test:postgres -- --run packages/plan-kysely/test/ticket-authorization.pg.mjs` | 移植元のseedで第1節の試験に合格 |
| [V2-12のWeb試験](V2-12-web-smoke.md) | ルートのtarballを使いNodeとworkerd 2026-12-03で認可32例、詳細200・404、開示項目とヘッダー、bundle入力を確認。本人確認は合成 |
| `integration/ticket/` の `build.sh`、`live.sh`、`live-list.sh`、`live-write.sh` | 生成物が一致。旧workspaceの検証用部品とローカルの実Presidioで詳細・一覧・更新の検出、停止、部分応答の抑止、取消・再送の試験に合格 |
| `pnpm run bench` | 既存の性能・メモリ予算に3回とも合格。認可単体のp95は固定条件で0.0338〜0.0350 ms、半数が本人ID条件の構成で0.0562〜0.0580 ms。HTTP全体の時間とは区別する |
| `pnpm run bench:dlp` | 既存の検査器・一覧・期限・メモリ予算に3回とも合格。実PresidioのHTTP応答時間の判定とは別に記録 |

旧 `v2/` はNode 22.12.0で別途 `pnpm run typecheck`、`pnpm run test:unit`（123合格、集計上の省略1件）、`pnpm run package:check`（Nodeとworkerd）を確認した。`AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000 node --import tsx scripts/with-fixtures.ts test:live test:gate` で一時PG 16と実Presidioを利用し、live 24件、gate 7件とも省略0で合格した。代理を含む旧経路の試験数は初回製品に加算していない。凍結仕様の29件のハッシュも一致した。

GitHub Actions、独立レビュー、実ホスト観測、正式な性能比較、公開は未実施。Week 6の判定と性能追求の保留を維持する。次のV2-16でネスト・配列の保護と封印を扱う。
