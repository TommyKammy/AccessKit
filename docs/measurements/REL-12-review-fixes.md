# REL-12　独立レビューとR-01〜R-05への対応

2026-12-22 JST。[ADR-064第4節](../adr/ADR-064-first-release-policy.md)に従い、製品候補 `80ec071c4ea72ef9b491b4a6c540e0c195deac59` と証跡 `7dec486fbaa0b9869349e2fac1da76893ab883d4` を別々に固定した。実装会話を渡さないClaude Code（Opus 5.6）の新規セッションでレビューし、同じセッションで補足確認した。対象は統合版の契約・実装・試験・配布と測定記録。**確認範囲でP0・P1は各0件、P2は1件、P3は4件。**

独立担当は通常試験940件、REL-09の入力13件、REL-11の両判定と修正版の原票を確認した。全リスクと全試験の個別照合、実サービス、実tarballの再導入、外部監査やリポジトリ履歴の機密情報検査は独立担当の確認に含まない。以下の修正後の回帰は実装側で行った。

## 後続の独立再レビュー

PO指定のClaude Code Opus 5.6が、OpenAI Codexによる修正 `23a07c3` を同じ独立セッションで再確認した。R-01〜05は解消。旧製品 `80ec071` 全体の実装モデルと別モデルの確認範囲は未確定で、修正差分と分けて[REL-13のR-06](REL-13-review.md)に記録する。

## 指摘と対応

| ID | 重要度 | 確認内容と対応 |
|---|---|---|
| R-01 | P2 | CASL基準の詳細とPATCHでSQLが各4文多い。POは比較の限界を明記し、追加の性能追求を保留する方針を採択した。[計測手順](../plan/rel-11/README.md)、[結果](REL-11-measurements.md)、[リリースノート草案](../release-notes/0.1.0-23a07c3.md)に反映した。 |
| R-02 | P3 | [配布検査](../../scripts/package-check.mjs)でSecretlintが旧依存の `fold.js` を取り込むとのコメントを削除した。[ADR-071](../adr/ADR-071-preview-export-boundaries.md)によるアダプター内部の範囲検査を対象の規則の直前に記し、許可規則を維持した。 |
| R-03 | P3 | [レビュー指示書](../review/v0.1-independent-review.md)で統合版と旧版の対象を区別した。Gatewayの5経路、旧経路の隔離、配布用SBOMと候補ごとの再生成を明示した。 |
| R-04 | P3 | [JSON処理のコメント](../../packages/gateway/src/json.ts)と[ADR-059](../adr/ADR-059-hono-gateway.md)で、同じキーを表す異なる表記 `"a"` と `"\u0061"` を例示した。パーサーの動作は変更していない。 |
| R-05 | P3 | [保証照合表](../plan/v2-22/guarantees.md)のG05から[未登録経路の拒否](../../packages/gateway/test/mark.test.mjs)、V02から[未分類の拒否](../../packages/contract/test/contract.test.mjs)を直接参照できるようにした。 |

### R-01の判断根拠

正常な詳細ではAが取得時に失効を1回多く照会し、監査の確定後にも3文で再確認する。新規のPATCHでは更新取引前がAで13文、Dで7文、取引内はともに15文、確定後はAで8文、Dで10文。全体ではAが36文、Dが32文になる。コード上の集計であり、各SQLの所要時間は未測定。D−Aが小さく見える可能性を明記して、結果は両実装のHTTP全体の比較に限って扱う。

固定候補で `node scripts/check-measurements.mjs` を両原票に実行した。初回 `50947577799` はNO-GO（終了1）、修正版 `50948659137` は計測欄GO（終了0）を再現し、各出力が保存済みの判定JSONとバイト単位で一致した。修正版は[SHA-256](REL-11-evidence.sha256)と[個別検査](../plan/rel-11/check_samples.py)も一致した。測定器、原票、判定器、予算、旧Week 6の判定を維持した。新たな性能測定や最適化は行っていない。

## 修正後の検証

macOS arm64、Node 26.13.0、pnpm 12.23.0、使い捨てのPostgreSQL 17.12と固定版の実Presidioを使用。`pnpm install --offline --frozen-lockfile --ignore-scripts` で導入した。

`pnpm run test`（型・生成・境界を含む）と `pnpm run test:postgres` を各設定で実行し、失敗・取消・省略は各0件。生成HTTPはGateの内数で、追加seedでも最低2,000件を維持した。

| AK_SEED | AK_RUNS | 通常 | 実PG | Gate | 生成HTTP | PATCH確定 |
|---|---:|---:|---:|---:|---:|---:|
| 20261203 | 2,000 | 940 | 179 | 4 | 2,000 | 52 |
| 20261220 | 500 | 940 | 179 | 4 | 2,000 | 67 |

- `pnpm run test:presidio` と `pnpm run test:ticket` が合格。起動5条件で初回一覧・詳細ともに200。検査停止時の更新取消、再起動後の受領証再送・配送、Projectのマスクと取消も確認した。
- R-04の例をソース、ADR、生成JSと型宣言から抽出し、実際の `parseStrictJson` で重複が `invalid`、異なるキーの対照例が `ok` になることを確認した。R-05の2試験は通常試験に含まれる。`node docs/plan/v2-22/check.mjs`、`node docs/history/check.mjs`、凍結パック29件の照合も合格した。

### 配布物への影響

別のチェックアウトに同じソースと配布検査の差分を適用し、`pnpm run package:check -- --offline` を通常・候補形式（`--candidate`）の各標準・PG付き（`--ticket-postgres`）で実行した。4構成が合格し、`node scripts/check-distribution.mjs` で各組の一致を確認した。実tarball、公開入口、型、peer、Quickstart、Web、PG付きのHTTPを含む。

[REL-09の保存物](REL-09-archives.md)と候補形式の各13梱包・176ファイルを照合した。12梱包は同一で、Gatewayの `dist/json.js` と `dist/json.d.ts` の例示コメントだけが変わった。今回の候補形式のGatewayのSHA-256は `2c8cfbee376e2cc06cf467e54e0553dfcc77c4771c18e81f1b7d04356a18519f`。配布用SBOMの差はGatewayのハッシュだけで、依存、審査済みlockテンプレート、NOTICE、公開APIの変更はない。

修正時点の確認はローカル検証。GitHub Actionsや外部照会、修正後の独立再レビュー、公開は行っていない。その後の独立再レビューと[REL-13の新候補の再検証](REL-13-candidate.md)は別に記録した。
