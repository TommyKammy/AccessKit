# REL-10　保存した公開候補を空のアプリに導入する

[REL-09の検証候補](../rel-09/README.md)専用のオフライン検査。再梱包時に実行した型・HTTP・Web試験に加え、保管した実物から3構成を導入し直す。[検証結果](../../measurements/REL-10-consumer.md)と[期待するpeerの参照元](../../measurements/REL-10-peers.json)を参照。

## 準備

1. [REL-09第1節](../rel-09/README.md)の手順で、証跡を含むチェックアウトとは別の場所に `80ec071c4ea72ef9b491b4a6c540e0c195deac59` を用意する。候補のルートに移動して凍結インストールまで済ませる。以下も同じシェルで行う。
2. 通常の配布検査2構成と[REL-07第2節](../rel-07/publication.md)で生成した候補一式を用意する。`out` は両構成を含む保存先。既にある場合は作成者、由来、対象コミットを確認してから使う。第三者から取得した配布物は[中断時の照合手順](../rel-08/recovery.md)で扱う。
3. 一時領域をworkspaceの外に用意する。依存キャッシュが不足する場合は停止し、[lockの審査手順](../v2-24/workspace.md)に戻る。

## 再導入

```bash
set -eu
: "${verify:?REL-09 verifier required}"
: "${out:?REL-07 evidence directory required}"
docs=$(cd "$(dirname "$verify")/../.." && pwd -P)
evidence=$(mktemp -d)
node "$docs/plan/rel-10/consume.mjs" "$out" > "$evidence/peers.json"
cmp "$docs/measurements/REL-10-peers.json" "$evidence/peers.json"
```

[検査スクリプト](consume.mjs)は開始時と終了時にREL-09の `--artifacts` を実行する。標準とPG付きは各構成の13梱包、Gateway単体は標準のうちGatewayとidentity-joseの2梱包を使う。新規の一時領域にコピーし、SHA-256を確認してから展開する。各利用側の導入には[候補の審査値](../../../test/consumer/locks/candidate-review.json)と[既存のlock処理](../../../scripts/consumer-lock.mjs)を使い、外部依存の再解決とlifecycle scriptの実行を禁止する。

- 導入後の全製品ファイルを保存したtarballのファイル一覧・内容と突き合わせる。
- 利用側と各製品のディレクトリからESMでpeerを解決する。指定版と実体のパスが一致し、当該アプリの配下にあることを確認する。型だけに使うpeerも含む。
- 標準とPG付きはQuickstartを実行する。Gateway単体では本体・JSON・上流呼出しの入口の型と実行、任意peerの不在、Facadeの読込み拒否を確認する。上流への通信は行わない。
- 結果は全構成が通った場合だけ出力し、一時アプリは終了時に削除する。各構成のlock、製品数、ファイル数、peerの参照元が保存値と異なれば `cmp` が失敗する。

この再導入だけではDBやworkerdを起動しない。これらは[通常の配布検査](../../README.md)とREL-07で、同じ候補から作った実tarballを使って確認する。差異が出た場合は入力・出力を区別して保存し、候補を変更したらREL-09から再確認する。
