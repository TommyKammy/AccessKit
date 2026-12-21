# V2-06　Ticket詳細の統合（2026-12-21 JST）

[ADR-063](../adr/ADR-063-integrated-ticket-contract.md)の採択記録`1203dd3`に続く実装。[統合契約の詳細7件](../plan/v2-05/ticket-contract.md)を英語の合成データで検証した。対象は`GET /v1/tickets/{id}`のみ。ループバック専用の[統合ホスト](https://github.com/TommyKammy/AccessKit/blob/d3876860e4232bb13178e996993fbfa546dd4337/examples/reference-host/src/ticket-detail/host.mjs)は起動時にこの経路だけを登録する。従来の参照ホストはV2-04の比較対象として別に保持し、新しいホストから転送しない。

## 確認した挙動

| 合成ケース | 結果 | 対応する受入項目 |
|---|---|---|
| 本人担当・通常行2件（一方は所有者が別人） | 各200。`id, title, status`だけを期待した順のUTF-8 bytesで照合。行版のETagと`no-store`あり | A06、D01、D03、E01 |
| 他担当の所有行、本人担当の制限行、他テナント、不存在 | 各404。公開コードと相関IDのみ、ETagなし。Presidio呼出し0件 | A02、A04、I01 |
| 役割取消後に同じ資格で再要求 | 404。過去の許可を再利用しない | A03、E02 |
| 未割当、service、ホストのscopeなし、JWTだけにscopeあり | 404。担当者・権限の推定なし | A03、A07、A10 |
| 代理、HTTPを含まないチャネル指定、失効した資格、旧セッション | 401。未登録の一覧は404、同じ詳細パスのPATCHは405。未読本文がある認証拒否は接続終了 | G01、G03〜06、RV-08 |
| DLP中の所属・役割・scope・ポリシー版・担当者・制限区分・件名の変更 | 遅れて完了した検査結果を破棄して404。資格の取消・期限切れは401。許可監査なし | E02、G04、I10 |
| 監査の挿入失敗・挿入無視 | 503。保護済みの本文も返さず、復旧後に再要求すると許可1件のみ | E01、E03 |
| 同時要求、停止と再起動 | 要求ごとに判定1件。待受停止後に旧入口へ転送せず、再起動後も他担当を拒否。監査と取消記録を保持 | INV-11、INV-14、撤回 |

表のIDは[既存の受入項目](../plan/v0.1/planning/acceptance-matrix.csv)との対応。各項目全体や製品全体の受入は含まない。

## 処理の境界

1. [資源定義](https://github.com/TommyKammy/AccessKit/blob/d3876860e4232bb13178e996993fbfa546dd4337/integration/ticket/build.mjs)はv2の`defineResourceContract`と`akField`で分類し、項目索引、書込上限、`stripAkMeta`を通した公開用Schemaとcatalogを[JSON](https://github.com/TommyKammy/AccessKit/blob/d3876860e4232bb13178e996993fbfa546dd4337/examples/reference-host/config/ticket-detail.generated.json)に生成する。公開用は`schema`だけ。生成時と起動時にV2-05のcatalogと照合し、未分類・列の重複・余分な開示を拒否する。workspace間に実行時依存を追加しない。
2. [一時SQLite](https://github.com/TommyKammy/AccessKit/blob/d3876860e4232bb13178e996993fbfa546dd4337/examples/reference-host/src/ticket-detail/store.mjs)で所有者と担当者を別々に保存する。制限区分と担当者は同じ行の版で保護する。scopeは所属に従属し、変更時に主体のepochを進める。テーブル、主キー、版更新のトリガー、active policyとcatalogのdigestを確認する。既存DBへの列追加やデータ移行は実施しない。
3. Gatewayで署名済みBearerを検証し、主体と所属をホストで解決する。資格の取消には署名対象の参照値を使い、資格原文を保存しない。役割・scopeはDBの値だけを使う。Facadeの`readRoute`から既存の`strict/1`とCASLで実体を一度判定し、登録した3項目を投影する。比較用の二重評価を行わない。
4. 既存の必須Detectorによる検査と封印を経て、開示直前に件名を追加検査する。変更可能な件名は検出時に非開示とし、置換後の文字列を返さない。追加検査で封印済みbytesを読み直さない。要求の中断と300msの期限を適用し、providerの欠落・不正応答・停止・期限超過は確認可能な場合に503とする。
5. 最後の短いSQLite取引で資格取消、主体の有効性、所属、scope、権限版、ポリシー、行版を再確認し、`ticket_read_decisions`に決定を1件追記する。監査失敗時は本文を破棄する。記録対象は認証後に詳細の判定に進んだ要求。許可は送達完了を意味しない。業務更新・受領証・成功outboxの追加は0件。Nodeの要求ごとの状態、SQLite、HTTP待受は参照ホスト側に閉じる。

## 実Presidioと障害注入

[実サービス試験](https://github.com/TommyKammy/AccessKit/blob/d3876860e4232bb13178e996993fbfa546dd4337/integration/ticket/live.sh#L27-L41)は新しいComposeプロジェクトを作り、実際のループバック接続先を再確認する。英語の合成件名に対する`PERSON`の検出を指定した。通常200、氏名検出404、制限行404、専用Analyzer停止後503。停止前のAnalyzer呼出し2回、Anonymizer呼出し1回。決定監査は順にallow、deny、deny、error。別の[回帰試験](https://github.com/TommyKammy/AccessKit/blob/d3876860e4232bb13178e996993fbfa546dd4337/examples/reference-host/test/ticket-detail.test.mjs)で既存の連絡先検出による非開示、検査障害、期限を無視するproviderも検査した。

この検証で使用した英語コーパスの指定はホストの構成であり、自動言語判定ではない。日本語・混在文の提供保留を継続する。運用環境での検出精度、外部の監査配送、一覧・PATCHの統合は未検証。

## 再現

macOS arm64、pnpm 12.23.0。ルートはNode 26.13.0、v2は22.12.0でそれぞれ`pnpm install --frozen-lockfile --offline --ignore-scripts`とビルドを実行。以下はルートからNode 26.13.0で実行する。

```bash
bash integration/ticket/build.sh
node --test examples/reference-host/test/ticket-detail.test.mjs
bash integration/ticket/live.sh
```

`build.sh`は既定で生成差分の検査だけを行う。資源定義を変更したときは`bash integration/ticket/build.sh --write`で再生成する。ルートの`pnpm test`に詳細試験を、[比較用CI](https://github.com/TommyKammy/AccessKit/blob/d3876860e4232bb13178e996993fbfa546dd4337/.github/workflows/reference-comparison.yml#L46-L49)に生成検査と実Presidioの試験を加えた。リモート実行は未実施。

## ローカル検証結果

| 実行場所・条件 | 結果 |
|---|---|
| ルート　`AK_SEED=20261203 AK_RUNS=2000 pnpm test` | 型・生成物・境界と786件合格。詳細20件を含む。省略0 |
| ルート　同条件で`pnpm run test:postgres`、`pnpm run package:check` | 既存の使い捨てPG 17で91件合格、既存の配布物検査合格。新しい詳細の業務DBはSQLite |
| ルート　`bash comparison/v2-04/run.sh` | 元の比較19件、一致9件、差分10件を再現。停止後3件 |
| v2　`pnpm run typecheck`、`pnpm run test:unit`、`pnpm run package:check` | 型・境界、単体123件、Node・workerdで合格。単体集計で省略した1件は結合で実施 |
| v2　`python3 -B -m unittest discover -s test/scripts -p 'test_*.py'`、`pnpm run test:startup:matrix` | 準備確認5件、起動・再起動5条件で初回200 |
| v2　`pnpm exec tsx scripts/with-fixtures.ts test:live test:gate` | 専用PG 16と実Presidioで結合24件、Gate 7件合格。省略0。固定58件と生成2,000件 |
| 凍結パック　`shasum -a 256 -c MANIFEST.sha256` | 29件一致 |

v2は`AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000`を使用した。V2-04の再実行とv2の回帰試験は、詳細20件と実Presidioを用いた統合試験とは別集計。

## 撤回と次の工程

対象の待受を閉じ、処理中の要求が終わってからDBを閉じる。決定監査と取消記録は保存する。従来の参照ホストは他担当の行と内部メモを許可するため、代替として公開しない。新しいホストを停止したまま修正・再検証する。V2-07ではこの詳細の許可集合・項目bytesを一覧と照合する。実ホスト観測の対象・期間は別途指定。性能の追求、Week 6再判定、二重強制、切替、公開は行っていない。
