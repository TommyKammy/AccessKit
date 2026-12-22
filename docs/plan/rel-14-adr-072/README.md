# REL-14　初回版の新規約 ADR-072-HTTP-1

[ADR-072](../../adr/ADR-072-preview-http-performance.md)採択後に新たに固定する 0.1.0 Developer Preview 候補専用。[正式候補 `e323125`](../../measurements/REL-14-e323125-candidate.md) と検証用commit `eb8ecd5` を固定した。[実行ID 51038332774の測定結果と再生記録](../../measurements/REL-14-e323125-linux.md)を参照。[f315bf9](../rel-14-f315bf9/README.md) 以前の記録には当時の手順と判定器を使う。

## 測定前に固定するもの

[リリース計画](../first-release.md)に従って候補のcommitとtreeを固定し、変更のない別々のcheckoutを2つ用意する。以下では候補のルートを作業場所とし、同じcommitから分岐した検証用checkoutの絶対パスを `h`、[REL-07 第2節](../rel-07/publication.md)で作成し保管した候補版2構成のディレクトリを `out` とする。Node 26.13.0、pnpm 12.23.0、審査済みの凍結依存を使用し、候補側でビルドを済ませる。

```bash
set -euo pipefail
: "${h:?}" "${out:?}"
test "$(git rev-parse HEAD)" = "$(git -C "$h" rev-parse HEAD)"
test -z "$(git status --porcelain)"
test -z "$(git -C "$h" status --porcelain)"
pin="$h/docs/measurements/REL-14-adr-072"
mkdir "$pin"
printf 'ADR-072-HTTP-1 %s %s\n' "$(git rev-parse HEAD)" "$(git rev-parse 'HEAD^{tree}')" > "$pin/candidate.txt"
shasum -a 256 .github/workflows/ci.yml .npmrc package.json pnpm-workspace.yaml pnpm-lock.yaml \
  release/preview.json test/consumer/locks/*.json test/consumer/locks/*.yaml \
  test/consumer/public-surface.json NOTICE > "$pin/inputs.sha256"
cp "$out/checked.txt" "$pin/archives.md"
cp "$out/standard/distribution.cdx.json" "$pin/distribution.cdx.json"
bash "$h/docs/plan/rel-14-adr-072/verify.sh" --artifacts "$out"
node "$h/docs/plan/rel-10/consume.mjs" "$out" --adr-072 > "$pin/peers.json"
```

検証用checkoutでこの5ファイルだけを確認して1コミットで追加する。候補側から `bash "$h/docs/plan/rel-14-adr-072/verify.sh" --workflow` を実行する。検証用commitの唯一の親が候補であること、両checkoutの変更有無、差分の範囲、規約・commit・tree・入力13件を検査する。検証用commit、原票、配布原本とハッシュは候補の外で保全する。

## 専用ジョブと合否

POが検証用pushを指示した時だけ、上記の検証用commitを `release/rel-14-adr-072` にpushする。[専用workflow](../../../.github/workflows/rel-14-adr-072.yml)はそのブランチの `candidate.txt` 追加時に起動し、初回実行だけを受け付ける。Linux x64で測定、障害・復旧試験、配布物照合と再導入を直列実行する。検証用ブランチはマージしない。欠測や上限超過を理由に再実行しない。

- [測定器](../rel-11/measure.mjs)と[一次判定器](../../../scripts/check-measurements.mjs)に `--adr-072`、[標本照合](../rel-11/check_samples.py)に `--workflow-072` を明示する。旧規約が既定。原票から規約を選ばない。標本照合には候補と検証用commit、Actions実行ID、一次判定の終了値を別途渡す。
- [測定条件](../v2-23/migration.md)の全42系列を維持する。共通HTTPの一覧20件は各組のp95増分が +5 ms を超えたら開示し、+10 ms を超えたら不合格。詳細とPATCHの上限は +5 ms。統合版と実検査の応答p95、準備を含む個別検査の上限は各300 ms。実検査一覧10件には増分条件を適用しない。
- 一次判定が失敗しても個別検査を照合する。終了1はNO-GO、違反がなく不足のみなら2でINCOMPLETE、全件成立なら0でHTTP測定のみGO。公開には[別の判定](../../measurements/REL-14-decision.md)が必要。
- `rel-14-adr-072-evidence` の原票 `report.json`、一次判定 `decision.json`、照合ログ `samples.log`、総合判定 `gate.json` を保全する。一次判定の `listOverTarget` は目標を超えた全組。総合判定では照合完了時だけ掲載し、該当なしは空配列、照合未完了は `null` とする。Actionsのサマリーにも照合結果を示す。公開前に[リリースノート](../../release-notes/0.1.0.md)の組番号、順序、A・Dのp95と増分を全組照合する。開示漏れがあれば公開しない。

## 保存原票の再現

取得時に原票の保管先で `shasum -a 256 report.json decision.json samples.log gate.json` の出力を別途記録する。信頼済みの検証用commitを `h` にcheckoutし、候補側で以下を実行する。検証対象の原票から実行IDや期待ハッシュを採用しない。

```bash
bash "$h/docs/plan/rel-14-adr-072/replay.sh" "$evidence" "$run_id" "$manifest"
```

4ファイルのハッシュと、再計算した後者3ファイルのバイト一致を確認してから判定の終了値を返す。手順の失敗や照合不一致は判定の再現成功に数えない。

## 実装時の確認（2026-12-22 JST）

- `node --test test/gate/measurement.test.mjs` は11件合格。凍結依存をオフライン導入したクローンで `pnpm run test` を実行し、AK_SEED / AK_RUNS が 20261203 / 2000 と 20261220 / 500 で各975件合格、スキップなし。
- YAML読み込みと全runステップのBash構文を確認した。仮の候補・検証用commitと合成標本で、workflowの一次判定、標本照合、サマリーをローカル実行した。逆順の組で +10 ms は開示付きGO、+10.0001 ms はNO-GOとなり、再生結果も一致した。原票なしはINCOMPLETE。異なる規約、予定外の追加ファイルを拒否した。
- 保存済みの旧規約で `06e553f` のGO、`f315bf9` のNO-GOを再現。両候補の一次判定は今回の判定器の既定動作でも保存分とバイト一致した。旧候補 `f315bf9` の保存物をオフラインで再導入し、3構成のpeer記録が一致した。
- 実装時点では候補固定、正式検証、独立レビュー、公開は未実施。採択後の検証状況は冒頭の候補記録に分けた。
