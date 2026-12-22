# REL-14　06e553fの照合手順

[製品と検証環境の固定値](../../measurements/REL-14-candidate.md)と[公開条件](../../measurements/REL-14-decision.md)を別々に確認する。製品は `06e553f`、専用ジョブは `514bf0e`。この手順を含む後続コミットは証跡用。旧候補 `23a07c3` の再現には[REL-13](../rel-13/README.md)を使う。

## 1. 製品を取り出す

信頼済みの証跡を含むリポジトリのルートから開始する。Node 26.13.0、pnpm 12.23.0と審査済み依存のキャッシュを使う。サービス試験には[開発ガイド](../../README.md)の使い捨てPostgreSQLと実Presidioを使う。

```bash
set -eu
root=$PWD
verify="$root/docs/plan/rel-14/verify.sh"
work=$(mktemp -d)
git clone --local --no-checkout . "$work/source"
cd "$work/source"
git checkout --detach 06e553f7e0f96eb49018010b7ecbeafddb1f7589
bash "$verify" --inputs
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm run build
bash "$verify" --inputs
```

[照合処理](verify.sh)はcommit・tree・作業差分、[入力13件](../../measurements/REL-14-inputs.sha256)、ツール版を確認する。試験系列ごとに新規クローンを使い、終了時にも確認する。製品の変更時は候補を固定し直す。

## 2. 梱包と保存物の再導入

候補ルートで通常の標準・PG付き配布検査を完了し、[公開手順 第2節](../rel-07/publication.md)に従い候補の2構成を作る。保存物を使う場合は、作成者と由来を確認した上で `out` に保管ディレクトリの絶対パスを指定する。

```bash
: "${out:?REL-07 output directory required}"
bash "$verify" --artifacts "$out"
node "$root/docs/plan/rel-10/consume.mjs" "$out" --rel-14 > "$work/peers.json"
cmp "$work/peers.json" "$root/docs/measurements/REL-14-peers.json"
bash "$verify" --artifacts "$out"
```

両構成の実ファイル、[梱包ハッシュ](../../measurements/REL-14-archives.md)、[SBOM](../../measurements/REL-14-distribution.cdx.json)、NOTICEを照合する。再導入は標準・PG付き・Gateway単体の空の利用側3構成。Linux側では同一commitから再作成した梱包を固定ハッシュと照合し、端末からの梱包転送を行わずに同一バイト列を再導入する。

## 3. 正式測定の再判定

[検証ジョブ](../../../.github/workflows/rel-14.yml)は検証用ブランチで当該workflowを変更するpushに限り動作する。測定条件は[REL-11](../rel-11/README.md)、個別検査の期限と原票の完全性は[R-16](../../measurements/REL-13-follow-up.md)に従う。検証専用の実行にはPOの指示が必要。既存の原票を再判定する場合は次の手順だけを使い、新たに測定しない。

[run 51007497705](https://github.com/TommyKammy/AccessKit/actions/runs/51007497705)の試行1で保存した `rel-14-evidence` を展開し、4ファイルのあるディレクトリの絶対パスを `evidence` に指定する。上記の製品ルートで実行する。

```bash
: "${evidence:?REL-14 evidence directory required}"
bash "$root/docs/plan/rel-14/replay.sh" "$evidence"
```

[再判定処理](replay.sh)は一時コピーの[ハッシュ4件](../../measurements/REL-14-evidence.sha256)を照合し、製品の一次判定と[補助検査](../rel-11/check_samples.py)を実行する。照合元のcommitとrunは原票と別に固定している。一次判定・標本集計・総合判定の3ファイルが保存結果とバイト一致し、かつ総合判定がGOのときだけ正常終了する。ファイル不足、照合失敗、NO-GO、INCOMPLETEでは停止する。ここでのGOはHTTP測定欄だけに適用する。
