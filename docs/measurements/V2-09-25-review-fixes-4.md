# V2-09〜V2-25　R-09・R-10・C-02の修正記録（2026-12-21 JST）

[前回の修正](V2-09-25-review-fixes-3.md)を含む再レビュー対象はツリー `7626ea8dc33dfe74ec59be150b47d365028dc947`。変更前にR-09の誤った代入が4件とも型検査を通り、R-10の上限変更、配列内の共用体、構造化保護の回帰試験が失敗することを確認した。

## R-09　文字列の検証ノード

[公開型](../../packages/contract/src/resource.ts)で、通常の文字列と正規表現を使う積のそれぞれに存在しない項目を明示した。[利用側の型試験](../../test/consumer/app.ts)では、`pattern`、`minLength`、`maxLength`、`allOf` が必ず存在すると仮定する代入を拒否し、`[Kind]` で判別して使う例を受理した。配布試験と同じハッシュのtarballを展開し、前回の再現コードで3つの文字列制約への代入がTS2322となり、4項目とも `any` に広がらないことを確認した。

## R-10　派生項目の制約と分類

[変換処理](../../packages/contract/src/schema.ts)を `stripAkMeta` と `defineResourceContract` で共有する。検証ノードが生成時の形を保っていることを確かめ、元の長さと追加の長さの共通範囲を採用する。契約の再定義では現在の分類と省略・読取専用の指定を保持する。空の範囲や内部の正規表現の書換えは両入口で拒否する。制約を広げる場合は[定義用APIの手順](../plan/v2-14/contract.md)に従い、元の定義から項目を作り直す。

- [契約の試験](../../test/contracts/v2-14-structure.test.mjs)と[構造化保護の試験](../../test/contracts/v2-16-structure.test.mjs)で、上限5に上限1を加える例を確認した。再生成後は `AB` を拒否し、`A` と `📕` を許可する。`readProtection.schema` に分類を保持し、保護設定の初期化も成功した。別の配布物インスタンスによる再定義も[利用側で確認](../../test/consumer/app.mjs)した。
- 別途、元と追加の制約を各7種類、必須指定を3通りとして147構成を検査。範囲のある117構成に各12入力、計1,404件で直接変換と公開SchemaのAjv、再生成後のTypeBoxの `Value.Check` と `TypeCompiler` が期待値に一致した。空の範囲30構成を直接変換・再定義の双方で拒否した。前回のCodeとTicketの派生・別インスタンス192件も再実行し一致した。

## C-02　汎用関数の移行

[公開API仕様](../plan/v2-11/public-api.md)に、引数と戻り値をともに `Static<typeof c.readSchema>` から取得する例を記載。配布物で同じ汎用関数をコンパイルし、文字列項目への数値の代入を拒否することも確認した。

## 検証条件と結果

macOS arm64、Node 26.13.0、pnpm 12.23.0、TypeScript 6.0.3。`9ab6c7593464ea47eb863b085d05a7c498962d6a` からの累積コード・試験13ファイルを `git diff --binary -- examples packages scripts test` で取得したSHA-256は `229378f46cbdce808b78ec47dd558b21ac9faec27179424092ae94ce467cf7fe`。旧3経路を除いた5つのcheckoutで同じ差分を使用し、`pnpm install --offline --ignore-scripts --frozen-lockfile` を実行。合成データ、loopback、使い捨てDBを使用した。

- `pnpm run test` は `AK_SEED=20261203 AK_RUNS=2000` と `AK_SEED=20261220 AK_RUNS=500` で各916件成功。失敗・省略0。型、生成物、依存境界、全資料のある作業ツリーでの `node docs/plan/v2-22/check.mjs` と凍結パック29ファイルの照合も合格した。
- `pnpm run package:check` は `--offline` の標準と `--ticket-postgres` 付きで成功。`node scripts/check-distribution.mjs` で13配布物と利用側lock 3件を照合。Web対象9単位も合格。前候補から変わったtarballは `@accesskit/contract` のみで、標準・PostgreSQLの実行時lockに新しい整合性値が反映された。依存とリポジトリのlockは不変。
- `pnpm run test:postgres` はPostgreSQL 17.12で両シードとも178件とGate 4件が合格。生成HTTP試験各2,000件はGateの内数。失敗・省略0。
- `pnpm run test:presidio` は起動・再起動5条件の一覧と詳細がすべて200。検出・非検出、異常応答、期限、停止、Projectのマスクと取消を確認した。`pnpm run test:ticket` は実Presidioでの詳細・一覧・更新、停止時取消、再起動、再送と配送が合格した。

今回は実装側のローカル検証。修正後の独立再レビュー、GitHub Actions、夜間全量、正式性能比較、実ホスト観測、公開判定は実施していない。性能追求の保留と旧候補のNO-GOを維持する。
