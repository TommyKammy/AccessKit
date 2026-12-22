# REL-13　固定候補の再検証

[候補記録](../../measurements/REL-13-candidate.md)と[レビュー対象の照合](../../measurements/REL-13-review.md)を合わせて読む。製品は `23a07c3`、Linuxの検証ジョブは `f2be58c`、この文書と検証結果は後続の証跡。検証用ブランチの先端を製品として扱わない。[REL-14の公開判定](../../measurements/REL-14-decision.md)はNO-GO。PR #108統合後のmainの検証結果と、この候補の正式測定を分けて記録した。

## 後続のレビュー記録

[詳細取得の再レビューとProjectの実PG回帰](../../measurements/REL-13-audit-fixes.md)は別コミットで確認した。[R-06の照合手順](../../measurements/REL-13-R06.md)の `python3 -B docs/plan/rel-13/review-scope.py --r06` は `c65c351` までの変更履歴をTSVで出力する。以下の正式測定の対象と判定は変わらない。

[Gemini追加レビューとR-10〜R-16の修正](../../measurements/REL-13-gemini-fixes.md)は `b86d92d` を起点とする。`f209a12` と証跡 `a6d852c` の独立再レビューを受け、[R-15・16の残件と文書を修正](../../measurements/REL-13-follow-up.md)した。`3e5a364` の再レビューでは一覧の終了処理にR-15の残件があり、[修正と再現確認](../../measurements/REL-13-list-finish.md)を行った。`fab6247` の独立再レビューは合格。実Presidioは再レビュー時に初回の期限超過があり、単独検証は合格。新候補の正式測定は未実施。以下の `verify.sh` は引き続き `23a07c3` 専用である。

## 入力の固定

信頼済みの証跡コミットがあるローカルリポジトリのルートで実行する。検証用のディレクトリはリポジトリ外に作る。Node 26.13.0、pnpm 12.23.0と審査済みの依存キャッシュを使う。

```bash
set -eu
root=$PWD
verify="$root/docs/plan/rel-13/verify.sh"
work=$(mktemp -d)
git clone --local --no-checkout . "$work/source"
cd "$work/source"
git checkout --detach 23a07c32fccb500d1ff964e39c59c7893ffd9901
bash "$verify" --inputs
pnpm install --offline --frozen-lockfile --ignore-scripts
bash "$verify" --inputs
```

[照合処理](verify.sh)はcommit・tree、追跡外を含む作業差分、[入力13件](../../measurements/REL-13-inputs.sha256)、ツール版を確認する。無視されたビルド出力を避けるため、[回帰](../../README.md)の系列ごとに新規クローンを使う。終了時にも入力照合を行う。ソース、lock、同梱文書などを変更して別コミットを選ぶ場合は再固定からやり直す。

## 配布と再導入

同じ候補で[開発ガイド](../../README.md)の通常梱包2構成を検証後、[REL-07第2節](../rel-07/publication.md)の手順で新規の `out` に候補2構成を作る。保管済みの原本を検証する場合は作成者と由来を先に照合する。以下は候補ルートから実行する。

```bash
: "${out:?REL-07 output directory required}"
bash "$verify" --artifacts "$out"
node "$root/docs/plan/rel-10/consume.mjs" "$out" --rel-13 > "$work/peers.json"
cmp "$work/peers.json" "$root/docs/measurements/REL-13-peers.json"
bash "$verify" --artifacts "$out"
```

[候補のハッシュ](../../measurements/REL-13-archives.md)、[配布用SBOM](../../measurements/REL-13-distribution.cdx.json)、NOTICE、両構成の報告と実ファイルを照合する。[再導入検査](../rel-10/README.md)は3構成で実行する。`--rel-13` を省くと旧候補の検査になり、現候補を拒否する。照合成功は保管原本の由来、npm権限、公開承認を証明しない。

## 正式測定と障害試験

[検証ジョブ](../../../.github/workflows/rel-13.yml)は専用ブランチで当該workflowを変更したpushにだけ反応する。Linux x64の別々のrunnerで測定と障害試験を直列実行し、一方が失敗しても他方の結果を残す。[REL-11の手順](../rel-11/README.md)を維持し、測定器には `--rel-13` を付ける。候補の入力照合先だけを変更する。比較順序、期待値、原票形式、判定基準は同じ。追加最適化、都合のよい標本の選択や取り直しは行わない。

### R-16以降の判定手順

判定器の終了コードと `decision.json` を保存し、不合格・中断時も次の必須ステップで `check_samples.py --workflow` を実行する。候補は入力照合済みのcheckout、測定器は検証ブランチのSHA、runはActionsの実行IDから渡す。Linux x64、42系列、個別検査と区間、件数、p95を照合し、`samples.log` と総合結果 `gate.json` を原票・一次判定と一緒に保存する。一次判定だけで合格にしない。

個別検査の超過を判定する前に、プロトコルと実行環境、系列の組・対象・経路、実Presidioの使用、ウォームアップ数と試行数を確認する。要求ごとに規定の検査数と正の有限時間を要求する。計測区間では同一要求の「最長の個別検査 ≦ 検査区間 ≦ HTTP全体」を確認し、単発検査では個別時間と検査区間の一致も求める。ウォームアップには区間の記録がなく、個別時間で照合する。

- 条件と入力が一致し、すべて合格すればGO（終了0）。既知の不合格または個別検査の300 ms超過はNO-GO（終了1）。同じ原票の別の要求に欠測があっても、整合した超過を消さない。
- 候補・環境・実行の不一致、原票不足、判定不能はINCOMPLETE（終了2）。矛盾した個別時間だけで不合格を確定しない。原票が未生成または空でも一次判定にINCOMPLETEを保存し、総合判定を実行する。いずれもジョブを通さない。過去の2ファイルは当時の照合方法で確認できる。

### 保存済み原票のオフライン照合

[run 50956712188](https://github.com/TommyKammy/AccessKit/actions/runs/50956712188) の試行1から取得した `rel-13-evidence` の2ファイルを同一ディレクトリに保管する。以下は `evidence` にその絶対パスを指定し、候補ルートから実行する。

```bash
(
  set -eu
  : "${evidence:?REL-13 evidence directory required}"
  bash "$verify" --inputs
  (cd "$evidence" && shasum -a 256 -c "$root/docs/measurements/REL-13-evidence.sha256")
  code=0
  node scripts/check-measurements.mjs "$evidence/report.json" > "$work/decision.json" || code=$?
  cmp "$work/decision.json" "$evidence/decision.json"
  cat "$work/decision.json"
  bash "$verify" --inputs
  python3 -B "$root/docs/plan/rel-11/check_samples.py" "$evidence" --rel-13
  exit "$code"
)
```

[候補の判定器](../../../scripts/check-measurements.mjs)の出力と保存値が一致したこと、[補助検査](../rel-11/check_samples.py)の結果、判定自体の合否は区別する。原票が不完全な場合は補助検査で完了扱いにしない。性能欄の判定と公開判断、実ホストの受入を分ける。
