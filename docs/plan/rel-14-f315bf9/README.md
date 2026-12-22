# REL-14　PR #110 統合後の正式候補 f315bf9

[固定値と実行結果](../../measurements/REL-14-f315bf9-candidate.md)および[公開判定](../../measurements/REL-14-decision.md)を参照。旧候補の再現には[06e553f 用の手順](../rel-14/README.md)を使う。

## 入力確認

検証用コミット `01ced957472e07a71d675008754bc460a90b16e8` またはその証跡を含む信頼済みのリポジトリで開始する。Node 26.13.0、pnpm 12.23.0、審査済み依存のキャッシュを使用する。試験系列ごとに別の新規クローンを用意する。

```bash
set -eu
root=$PWD
verify="$root/docs/plan/rel-14-f315bf9/verify.sh"
work=$(mktemp -d)
git clone --local --no-checkout . "$work/source"
cd "$work/source"
git checkout --detach f315bf90c02e9fa1f1e99c172379f5e7e466b26f
bash "$verify" --inputs
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm run build
bash "$verify" --inputs
```

[開発ガイド](../../README.md)の手順で各試験を行い、終了後も同じ検査を行う。固定する対象は製品のcommit・treeと[入力13件](../../measurements/REL-14-f315bf9-inputs.sha256)。検証側のcheckoutを製品として使わない。

## 保存した配布物の再導入

通常版の標準・PG付きの検査後に、[REL-07 第2節](../rel-07/publication.md)で候補版2構成を作る。保存済みの配布物では保管元と来歴を確認し、両構成を含むディレクトリの絶対パスを `out` に指定する。以下は上記の製品クローンで実行する。

```bash
: "${out:?REL-07 output directory required}"
bash "$verify" --artifacts "$out"
node "$root/docs/plan/rel-10/consume.mjs" "$out" --rel-14-f315bf9 > "$work/peers.json"
cmp "$work/peers.json" "$root/docs/measurements/REL-14-f315bf9-peers.json"
bash "$verify" --artifacts "$out"
```

[梱包一覧](../../measurements/REL-14-f315bf9-archives.md)、両構成の実ファイル、[SBOM](../../measurements/REL-14-f315bf9-distribution.cdx.json)、NOTICEと3利用構成のpeerを照合する。公開操作は含まない。

## 正式検証

[検証専用workflow](../../../.github/workflows/rel-14-f315bf9.yml)は `release/rel-14-f315bf9` への当該workflowの変更を含むpushだけで起動する。専用ブランチのpushにはPOの指示が必要。試行1のUbuntu 24.04 x64で製品checkoutを毎回固定し、[REL-11の測定条件](../rel-11/README.md)でHTTP測定、障害試験、再構成した配布物のハッシュ照合・オフライン再導入を順次実施する。通常CIの予算検査と区別する。欠測や閾値超過の隠蔽につながる再測定は行わない。

## 保存した測定結果の照合

[専用run 51027282039](https://github.com/TommyKammy/AccessKit/actions/runs/51027282039) の `rel-14-f315bf9-evidence` を[測定記録](../../measurements/REL-14-f315bf9-linux.md)のZIPハッシュと照合して展開する。4ファイルのあるディレクトリの絶対パスを `evidence` に指定し、上記の製品クローンで実行する。

```bash
: "${evidence:?EVIDENCE_DIRECTORY required}"
bash "$root/docs/plan/rel-14-f315bf9/replay.sh" "$evidence"
```

[再判定処理](replay.sh)は一時コピーで[原票と判定3ファイル](../../measurements/REL-14-f315bf9-evidence.sha256)のハッシュ、製品・検証用commitとrun、再作成した判定3ファイルのバイト一致を確認する。今回の原票では標本検査に成功した上でNO-GOを再現し、終了コードは1となる。終了コードだけで照合失敗と測定不合格を区別しない。
