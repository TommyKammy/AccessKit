# ADR-062 | v1とv2を一つのAccessKitに統合する

- 状態　accepted（2026-12-20、PO決定）
- 決定範囲　製品の統合方針。個別のAPI、実装の採否、配布構成、公開日は未決定
- 関連　[ADR-061](ADR-061-staged-v2-integration.md)・[v2の設計判断](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/adr/ADR-001-why-accesskit-v2-over-raw-casl.md)・[開発計画](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/plan/upstream-integration.md)

## 決定

このリポジトリの従来の実装を開発上「v1」と呼ぶ。公開済みの版番号を示すものではない。**v1にv2の成果を統合し、一つのAccessKitとして開発する。** 同じ責務について二つの製品系列を恒久保守する計画は置かない。初回の安定APIを設計する段階なので、旧APIの互換層や既存利用者向けの並行運用を必須要件にしない。

[ADR-061](ADR-061-staged-v2-integration.md)の独立workspaceとCIは、差分を測りながら統合するための一時的な境界とする。同居・参照比較の間は両側の挙動と依存境界を固定する。将来のAPIやパッケージ構成をv1の13個、v2の5個のどちらかに固定する必要はない。

## 統合の判断基準

- **契約と入口**　v2の `ResourceContract` で分類、投影、書込対象を一元管理できる範囲を調べる。v1のGatewayとFacadeが担う経路制限、認証、応答確定、未読本文への対処を検証対象に含める。HTTPとMCPが同じ資源を扱う場合もチャネルと委任の条件を区別する。
- **認可と保護**　ホストが確定する権限と失効、mandatory deny、テナント分離、一覧の絞込みとcursor、入力・出力のDLPを維持する。v2のネスト・配列投影、本人と代理の権限の積、保護済み応答を独立した期待値で検証する。代理実行の有効化は別の決定に従う。
- **書込と監査**　業務更新、受領証、監査outbox、再送、配送の各保証を確認する。成功時と障害時の業務行・受領証・監査を実DBで検査する。比較のために業務更新や通常監査を二重に行わない。

API名や引数の変更と、認可・開示・監査の意味の変更を区別する。[INV-01〜19](../plan/v0.1/docs/12_Security_Invariants.md) と [v2の不変条件](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/AGENTS.md)を維持する。契約変更は影響、理由、置換先、試験を記録し、該当ADRと契約・fixtureを先に整える。未確認の差や保証の欠落がある経路は統合済みに数えない。

## 完了条件と撤回

統合対象ごとに、採用する契約、判定の責任を持つ実装、回帰試験、依存と配布対象を一つの対応表に残す。両側の独立した期待値を満たし、意図した差が説明され、同じ操作を二つの製品経路で保守する必要がなくなった時点で重複を整理する。新経路に問題があれば当該差分を戻せるようにし、試験と比較記録を残す。

製品内部の統合と、業務ホストへの導入は別の判断とする。実ホスト観測の対象・期間、二重強制、切替、公開には従来の判断が必要である。v2のWeek 6判定、[追加最適化の保留](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/adr/ADR-002-pause-performance-tuning.md)、日本語・混在文の提供保留を変更しない。
