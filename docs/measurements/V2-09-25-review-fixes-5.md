# V2-09〜V2-25　R-11の修正記録（2026-12-21 JST）

[前回の修正](V2-09-25-review-fixes-4.md)を含む再レビュー対象はツリー `c14d5c5b66cc3068244b8778a74df914f8279299`。その候補で無制約の `Type.String()` から派生させた項目に `minLength: 3` と `maxLength: 1` を指定すると、`defineResourceContract` は拒否し、`stripAkMeta` は両方の値を返した。通常・Partial・Requiredの3試験が修正前に失敗した。

## 修正と回帰試験

無制約の文字列に元の制約を復元するためのシンボルは付かない。[文字列の復元処理](../../packages/contract/src/schema.ts)で、シンボルがない場合の早期リターンより前にTypeBoxの文字列ノードにも共通の上下限検査を適用した。下限と上限が等しい指定は有効とする。[定義用API](../plan/v2-14/contract.md)に両入口の規則を明記した。

- [回帰試験](../../test/contracts/v2-14-structure.test.mjs)では、通常・Partial・Requiredで上下限の逆転、負数、小数、安全整数の範囲外を両入口がTypeErrorで拒否した。上下限をともに1にした場合の絵文字1文字、長さ超過、省略可否と分類保持も確認した。[配布物の実行試験](../../test/consumer/app.mjs)では別インスタンスで変換し、矛盾を拒否して上限0を保持した。
- 前回レビューと同じ合成試験108構成を再実行。空の範囲30構成を `defineResourceContract` と `stripAkMeta` の双方が拒否した。修正前は直接変換で3構成に不一致があった。残る78構成では読取・一覧・PATCHの各15入力、計3,510件でAjv、TypeBoxの `Value.Check` と `TypeCompiler` が期待値に一致した。
- 別インスタンスで配列内のnullableな文字列に長さを追加した試験でも、不正な12構成を両入口が拒否し、有効な12構成の96入力で期待値に一致した。正規表現7種類を使う既存の追加試験336件も一致した。

## 検証条件と結果

macOS arm64、Node 26.13.0、pnpm 12.23.0、TypeScript 6.0.3。`9ab6c7593464ea47eb863b085d05a7c498962d6a` からの累積コード・試験13ファイルを `git diff --binary -- examples packages scripts test` で取得したSHA-256は `dfa90ecc3d842191cc01b50f532c935cdbd4fb00cbd4e9cc97e637e12c402368`。旧3経路を除いた5つのcheckoutで同じ差分を使用し、`pnpm install --offline --ignore-scripts --frozen-lockfile` を実行。合成データ、loopback、使い捨てDBを使用した。

- `pnpm run test` は `AK_SEED=20261203 AK_RUNS=2000` と `AK_SEED=20261220 AK_RUNS=500` の各919件が成功。失敗・省略0。型、生成物、依存境界、全資料を使った `node docs/plan/v2-22/check.mjs` と凍結パック29ファイルの照合も合格した。
- `pnpm run package:check` は `--offline` の標準と `--ticket-postgres` 付きで成功。`node scripts/check-distribution.mjs` で13配布物と利用側lock 3件を照合。Web対象9単位も合格。前候補から変わったtarballは `@accesskit/contract` のみ。標準・PostgreSQLの実行時lockに整合性値が反映された。依存とリポジトリのlockは不変。
- `pnpm run test:postgres` はPostgreSQL 17.12で両シードとも178件とGate 4件が合格。生成HTTP試験各2,000件はGateの内数。失敗・省略0。
- `pnpm run test:presidio` は起動・再起動5条件で一覧と詳細がすべて200。検出・非検出、異常応答、期限、停止、Projectのマスクと取消を確認した。`pnpm run test:ticket` は実Presidioでの詳細・一覧・更新、停止時取消、再起動、再送と配送が合格した。

今回は実装側のローカル検証。修正後の独立再レビュー、GitHub Actions、夜間全量、正式性能比較、実ホスト観測、公開判定は実施していない。性能追求の保留と旧候補のNO-GOを維持する。
