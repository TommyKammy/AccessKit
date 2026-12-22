# REL-09　検証候補の固定と引継ぎ

**対象は `80ec071c4ea72ef9b491b4a6c540e0c195deac59` の AccessKit 0.1.0 Developer Preview。** [回帰記録](../../measurements/REL-09-regression.md)とこの手順は検証後のコミットに置く。検証時にブランチの先端を使うと、後から追加した証跡まで候補に混ざる。後続の検証では必ず上記コミットを指定する。

## 1. 別の作業場所で入力を確認する

この手順を含む信頼済みのチェックアウトのルートから以下を実行する。手元に候補のGitオブジェクトと審査済みの依存キャッシュを用意する。[開発ガイド](../../README.md)の実行環境とサービスの隔離条件を守る。

```bash
set -eu
verify="$PWD/docs/plan/rel-09/verify.sh"
candidate=80ec071c4ea72ef9b491b4a6c540e0c195deac59
work=$(mktemp -d)
git clone --local --no-checkout . "$work/source"
cd "$work/source"
git checkout --detach "$candidate"
bash "$verify" --inputs
pnpm install --offline --frozen-lockfile --ignore-scripts
bash "$verify" --inputs
```

[照合処理](verify.sh)は候補のルートで、コミット、tree、作業ツリー、[入力13件](../../measurements/REL-09-inputs.sha256)、Node・pnpmの版を検査する。検証後にも `bash "$verify" --inputs` を実行する。Gitが無視するビルド出力や導入済み依存は検査できないため、系列ごとに新規チェックアウトと凍結インストールから始める。依存の再解決、試験の期待値変更、過去の出力の再利用で不一致を解消しない。

## 2. 梱包と利用側lockを照合する

[通常検査2構成](../../README.md)を済ませてから、同じ候補で[REL-07第2節](../rel-07/publication.md)を実行する。以下の `out` はその手順で作成した、新しい標準・PG付きの両構成を含む保存先。事前に作成者と由来を確認した保管原本にも同じ検査を使える。

```bash
bash "$verify" --artifacts "$out"
```

[候補の名前・版・SHA-256一覧](../../measurements/REL-09-archives.md)と `checked.txt` を照合し、[REL-08の検査](../../../scripts/reconcile-preview.mjs)で両構成の報告、審査値、利用側lock、実ファイル、メタデータを再確認する。通常梱包や取得元不明のファイルを渡さない。第三者のレジストリからの取得物は[中断対応の手順](../rel-08/recovery.md)で別に扱う。照合の成功は由来、実行環境、実際の公開状態、公開承認を証明しない。

## 3. 証跡を引き継ぐ条件

- 実施ごとに候補、lock、環境、実行コマンド、seed、結果、欠測と証跡の参照を残す。実行結果は検証対象の外に保存する。失敗、候補不一致、欠測を分け、[ADR-064第4節](../../adr/ADR-064-first-release-policy.md)に従う。
- REL-10では配布物を利用する側の結果を確定する。REL-09と同じ入力・梱包・実行条件の証拠は対応する検査に結び付け、同じケースを二重計上しない。
- REL-11の[正式比較](../v2-23/migration.md)に使う基準CASL、測定器、DB初期状態、実行条件の固定と同等性の確認は実測前に行う。統合CIの予算検査、旧版の比較結果、集計器のテストデータで代用しない。
- 対象コミットを変更した場合は候補の固定からやり直す。同じ梱包でも別コミットの結果は流用しない。公開時に窓口やリリース文書の更新を取り込んだ別コミットを選ぶ場合も同様。元の照合表や失敗記録を上書きしない。
