# ADR-067 | 初回リリースの実行環境と検証範囲

- 状態　**proposed**（V2-12、2026-12-21 JST、POの採否待ち）
- 前提　[ADR-063](ADR-063-integrated-ticket-contract.md)・[ADR-064](ADR-064-first-release-policy.md)・[ADR-065](ADR-065-unified-architecture.md)・[ADR-066](ADR-066-public-api.md) は採択済み。
- 決定範囲　統合後のDeveloper PreviewでサポートするNode版、Web標準の境界、DB、[実行環境別の検証表](../plan/v2-12/runtime-matrix.md)。移植中の両workspace、配布設定、CIは今回変更しない。

## 提案

**初回のHTTP参照構成はLinux x64、Node.js 26.13.0を最低とする26系、PostgreSQL 17.12を最低とする17系に絞る。** 純粋な判定とWeb標準を使う処理はNode固有のAPIから分離し、workerdでも利用側試験を必須とする。DBドライバ、NodeのHTTP接続、Secretlintを含むTicketホスト全体の動作保証はLinuxの参照構成に限定する。

| 比較案 | 利点と負担 | 判断案 |
|---|---|---|
| Node 22.12・24・26の複数系列 | 導入先の選択肢が増える。ルートの13単位は全て `engines.node: >=26`。旧v2の5単位の試験だけでは各系列でのHTTP接続、期限、DB、検査器を保証できない | 初回は見送り |
| Node 26系だけで全試験を行う | 現行ルートの基準を維持できるが、Web標準の部品にNode固有の依存が入った場合に実行時の差を検知できない | 見送り |
| Node 26系の参照構成とWeb標準の部品を別々に検証 | 実際に導入する構成を一つに絞り、公開APIから純粋な処理を再利用できることも確認できる | 推奨 |

### 1. バージョンの根拠

[G0-05 D6](../measurements/G0-05-gate-report.md)のNode 26採用とNode 24互換試験の見送り、[ADR-020](ADR-020-test-runner-node-test.md)のテストランナーを維持する。[Node.jsの公式計画](https://github.com/nodejs/Release/blob/main/schedule.json)では22系は2027年4月、24系は2028年4月、26系は2029年4月にサポート終了予定。既存利用者の移行を要しない初回版で22系の統合対応を新設する利点は小さい。

26.13.0は[現行CI](../../.github/workflows/ci.yml)で固定し、[今回検証した版](../measurements/V2-12-runtime.md)。依存が一律にこの版を要求するわけではない。現行の `>=26` は26.0〜26.12と将来のmajorも許す。統合後のNode利用側向け `engines.node` は `>=26.13.0 <27` を提案する。V2-24で開発設定、REL-01〜03で配布物と導入文書を揃える。移植中のv2は `>=22.12.0` のままとし、Node 26専用のコードを持ち込まない。

[ADR-037](ADR-037-postgresql-kysely-plan-adapter.md)の一覧・RLSとTicketの更新・監査を一緒に検証できるPostgreSQL 17を基準にする。[PostgreSQLの公式保守方針](https://www.postgresql.org/support/versioning/)で17系は2029年11月までの予定。16系は移植元の回帰確認に残し、18・19系を含む他のmajorへの互換性は未判定とする。SQLiteはローカルの合成例専用で、PGの取引・RLS・並行性を代替しない。

### 2. 実行境界

- **定義と実行を分離する。** `contract` は生成時にTypeBoxを使用する。coreは外部実行依存0を維持する。Web標準の経路からNode組込み、専用ドライバ、互換ポリフィルを読み込ませない。型だけの参照も[依存の上限](../plan/v2-10/migration-map.md)と照合する。
- **ホストが接続を担う。** Gatewayの `fetch(Request)` と実際のソケットを分ける。NodeのHTTPアダプタは中断や未読本文の残る拒否で接続を終える。DB接続、失効・期限の再確認、監査の配送もホストが担当する。
- **機能を省略して他の環境に移さない。** 必須の検査器・DB・監査を用意できない操作は受け付けない。Presidioは実サービスで確認し、adapterの配布はD3の別判断。workerdの試験は特定のクラウドへの導入、ブラウザでの認可、全公開APIの互換性を保証しない。

### 3. 更新と移行

採択後もCIの版を浮動指定にしない。候補ごとに最低版と採用する保守更新版を記録し、異なるときは両方を[検証表](../plan/v2-12/runtime-matrix.md)に従って試験する。更新時はNode、DBイメージのdigest、依存、利用側lock、実行環境の差分を記録する。最低版が運用上不適切になれば下限を再審査し、古い版を推奨し続けない。major追加や保証の縮小はPOが判断する。

V2-22〜25で移植前後の証拠、単一workspace、CIを照合する。PG 16での既存試験は統合先のPG 17で同じ保証を再現してから廃止を判断する。失敗・未検証時は旧検査を維持しV2-26の削除を止める。Week 6のNO-GO、性能追求の保留、実ホストの対象・期間と公開の別判断は維持する。
