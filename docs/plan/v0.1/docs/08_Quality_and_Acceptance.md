# 08 | 品質保証・受入基準

## 1. テスト戦略

acceptance-matrix.csvを受入条件の正本一覧とする。各Issueは対応するIDを明示し、実行結果（pass/fail/not-run、command、環境、artifact hash、seed、残課題）を記録する。単体成功だけでhost統合を合格にしない。テスト期待値は実装から生成せず、独立したポリシー仕様と合成fixtureで定義する。通常ケース・境界・負のケース・失効競合・障害回復を含める。第三者や実システムに対する試験は行わない。

| レイヤ | 検証 |
|---|---|
| Pure core | 型、schema、meaning、固定入力、境界、fail closed、DOM/IO非依存 |
| Provider contract | CASL公開APIでの期待値照合、順序の独立性、条件欠落、実体subject、field集合、エラー変換 |
| Property | 異tenantはallow不可、mandatory deny追加でallowへ変化不可、出力key⊆許可集合、plan結果と単体認可同値。fast-checkのseedと縮小例 |
| Async model | context/epoch失効、cancel、abort無視、timeout、callback再入、並列完了順の入替。テストschedulerの制御下で有限ケース |
| Host integration | 実SQLite複数接続、権限失効対更新、DB commit・response喪失、outbox、一覧paging、再起動。PostgreSQLは対応を宣言する前に別検証 |
| HTTP integration | loopbackで実bytes、UTF-8、header、未対応route、token claim、期限・鍵失効、stream拒否、response封印 |
| Real external OSS | mockで契約を先行、固定tag/digestの実体で後から検証。認証・ライセンス・データ隔離を含む |
| Distribution | tarballから空consumerで型チェック・実行・bundle、export境界、lockfile/SBOM、core外部依存0 |

## 2. 性能の仮目標（未測定）

開発機の性能を前提に本番の全環境へ一般化しない。G0で同一fixtureのCASL素の評価とAccessKit compositionを比較し、A1/D1/E1/I1で計測する。以下は採用判定の初期予算であり、未達の場合は原因・トレードオフ・新予算を提示し承認を得る。セキュリティ検査を省略して達成してはならない。

| 測定 | 暫定目標・条件 |
|---|---|
| pure core | gzip 20 KiB以下、外部runtime依存0、DOM/Node importなし |
| AuthZ標準profile | core+validator+CASL providerを実consumerで累積gzip 60 KiB以下（暫定） |
| JSON protection profile | AuthZ+projection+redact+enforcement累積gzip 100 KiB以下（暫定） |
| hot authorize | compile済みpolicy（ADR-015）、典型32 rules・各4条件・1件、request入力検証込み p95 1ms以下、p99も記録 |
| policy compile | 256 rules・上限近傍、schema+semantic+catalog照合+provider変換のcold time/heap。G0で目標固定 |
| epoch粒度 | 同一tenantで主体のrole変更を一定頻度で発生させ、無関係主体の読取・cursorのSTALE_CONTEXT率が0であること（I10） |
| JSON projection | 10 KiBの登録済みDTO、p95 2ms以下（D1） |
| DB一覧 | 10万合成rows、100件page、同一tenant filter、適切なindex、単体一致確認込みp95 100ms以下を初期目標 |
| DLP | 1/16/64 KiB日本語・英語text、Detector別p50/p95/p99・検出精度・timeout率。具体値はD2採用試験で固定 |
| memory | 各profileのbaseline、最大入力・並列上限、連続1000回＋cleanup後のheap/RSSを比較。無限のleak proofとはしない |

測定条件: Node・OS・CPU architecture、温度/並列負荷、入力サイズ、rule数、compileと評価の別、検証・traceの有無、warm-up、繰返し回数、raw samplesを保存。少なくとも3回の独立run、warm測定1000回を基本。遅い外部サービスは別測定。gzipは実consumer bundleを生成して同一設定で計測し、tree shaking・CSS・WASM・runtime helper・外部依存を隠さない。cold startとwarm throughputを混同しない。性能テストで未処理例外・browser error・timeoutは失敗。

## 3. DLP評価（D2/D3）

合成データで分類ごとにpositive/negative、表記揺れ、日本語・英語、位置offset、誤検出を含む評価コーパスを用意。分類別precision/recall、FN/FP件数、処理時間を記録。単なる個数平均ではなく秘密情報・PII等の影響別評価。既知の固定パターン合成fixtureで漏れ0は必須だが、未知情報の検出率100%とはしない。Presidio等の評価閾値はD3前にリスクオーナーと決める。実際の個人情報・認証情報を学習・ログ・試験に入れない。DLPの未検出を権限付与にしない。

## 4. Gateと停止基準

- **G0:** 上流適合PoC、lock、license、SBOM、実行環境、ADR、採否記録。mandatory invariant不成立・重大な供給網問題ならA1を止める。
- **A1:** A01〜A12/Q03、core/adapter独立試験、authorization-casesとpolicy-invalid-cases全件一致。認可誤許可0。
- **I0:** I00。参照ホストの単体GETで契約を実ホストから使え、発見した契約の不備をD1/E1着手前にADR/Issueへ反映済み。
- **D1/E1:** D/E系（E05含む）、出力閉鎖・エラー時非配送。未許可field漏えい0、未検査データ配送0。
- **I1:** I01〜I08・I10、実DBで更新/失効/paging/outbox。Retraced実結合（I09、I1-09）が未実施ならmockと区別してConditional Go。既存業務ホストの認可を置き換える許可ではない。
- **G1/D2:** G/L系、隔離loopback、実byte/timeout、Detector契約。未対応route・形式の素通しなし。
- **I2:** O系、実Onyx CEで正規認証、公開corpus分離、応答検査、再送と人間移管を確認。mockのみなら実連携No-Go。
- **D3/D4/U1:** 個別Gate。必要性、license、保護契約、負のケースを満たす。初期の完成判定に含めない。

P0/P1相当（広範な漏えい、現実的な越権・データ破壊・必須検査の迂回）はリリース阻害。修正に新しいエンジンや大規模再設計が必要なら設計レビューへ戻る。P2は対象scopeの契約不整合として修正または明示的な制限。P3は文書・小さな改善。全テストが緑でも独立レビューを行う。対象外・未検証・残余リスクはrelease noteに必ず記載。
