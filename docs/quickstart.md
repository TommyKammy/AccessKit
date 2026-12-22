# Quickstart　連絡先を1件読み取る

同じ連絡先に対して、所属先が一致した場合のメールの部分マスクと、別テナントでの拒否を確認します。DB、Docker、トークン、外部の検査サービスは不要です。例には合成データだけを使います。部分マスク後も識別の手掛かりが残ります。[保護の限界と自由文検査の範囲](security-guide.md)も確認してください。

## 1. 空のアプリに導入する

[0.1.0 Developer Preview](https://github.com/TommyKammy/AccessKit/releases/tag/v0.1.0) のソースを展開し、ルートで実行します。必要なものは Node.js 26.13.0、pnpm 12.23.0、tar です。製品の Node.js 対応範囲は `>=26.13.0 <27` です。

```bash
node --version
pnpm --version
pnpm install --frozen-lockfile --ignore-scripts
pnpm run quickstart
```

初回は外部依存の取得に公式 npm レジストリを使います。製品と利用側の依存を両方キャッシュ済みなら、上の導入・起動コマンドを次の2行に置き換えられます。

```bash
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm run quickstart -- --offline
```

コマンドは13パッケージをクリーンビルドし、実際の配布用アーカイブ（tarball）を作ります。作業ツリー外の空ディレクトリに、[標準構成の審査済みlock](plan/v2-24/workspace.md)を使って導入します。型検査と正常・異常の両方の実行を確認すると、次の3行に続いて `cd` と `node run.mjs` が表示されます。

```text
org-a {"email":"a***@example.test"}
org-b DENY
Quickstart OK
```

**表示された `cd` と `node run.mjs` を実行してください。** 先頭2行が再現します。`Quickstart OK` は初回の検査完了時にだけ表示されます。

## 2. 結果を読み解く

[contact.ts](../examples/quickstart/contact.ts) と [run.mjs](../examples/quickstart/run.mjs) のコピーが、移動先の `consumer/` にあります。ここで編集して `node run.mjs` を繰り返せます。

| 段階 | 例で確認できること |
|---|---|
| 項目の定義 | `defineResourceContract` で `email` に部分マスクを指定し、`note` を制限対象に分類します。定義から認可用の項目一覧と読取保護の設定を取得します。 |
| 権限の確認 | `org-a` に所属する担当者に `email` の読取だけを許可します。`org-b` の行は `authorize` が拒否し、データを返しません。 |
| 応答の保護 | 許可した行を `protectRead` に渡します。メールの先頭1文字とドメインが残り、許可していない `note` は出力されません。保護済みのバイト列をそのまま表示します。 |

試しにコピーの `contact.ts` で `alex@example.test` を `bea@example.test` に変更して実行すると、1行目が `org-a {"email":"b***@example.test"}` に変わります。2行目は引き続き `org-b DENY` です。

## 3. 設定ミスを再現する

同じ `consumer/` で、定義にない項目を許可する設定を選びます。

```bash
node run.mjs --invalid-policy
```

標準エラーに `POLICY_SETUP_FAILED` が出て、終了コードは1です。読取前に停止するため標準出力は空です。これは `org-b DENY` のように正常な設定で行を拒否した場合と区別できます。`node run.mjs` で通常の設定に戻ります。

| 症状 | 確認すること |
|---|---|
| Node や pnpm の版が一致しない | 手順1の版で新しいシェルを開き、ルートでやり直します。 |
| オフラインで依存が見つからない | 利用側にも別途依存があります。レジストリへの接続が可能な環境で手順1の通常コマンドを使います。 |
| `Consumer inputs or lock changed` | ソース、設定、lockが同じ版か確認します。審査値は書き換えず、同じ版のクリーンなチェックアウトからやり直します。 |
| `ERR_MODULE_NOT_FOUND` | 表示された `consumer/` にいるか、隣に `tarballs/` があるか確認します。一時ディレクトリが消えていればルートから再作成します。 |
| `QUICKSTART_FAILED` や出力の不一致 | 編集した契約、項目名、保護設定を確認します。元データの表示に切り替えず、新しい例で切り分けます。 |

## 4. ソースがない場所でもう一度導入する

任意の手順です。未編集の `consumer/` から次を実行します。macOS / Linux のシェルを想定しています。作成済みの `node_modules` はコピーしません。

```bash
(
  set -eu
  demo=$(mktemp -d)
  mkdir "$demo/consumer"
  cp -R ../tarballs "$demo/"
  cp .npmrc package.json pnpm-workspace.yaml pnpm-lock.yaml contact.ts run.mjs scan.ts "$demo/consumer/"
  cd "$demo/consumer"
  pnpm install --offline --frozen-lockfile --ignore-scripts
  node run.mjs
  pwd
)
```

同じ2行と新しい作業先が表示されます。lock と設定は `../tarballs/` を相対参照します。保管する場合は `consumer/` と `tarballs/` を一緒に移してください。不要になったら、編集内容を確認してから作成した一時ディレクトリだけを削除します。

## 次の例に進む

同じ `consumer/` で `node scan.ts` を実行すると、自由文に含まれる合成メールが置き換わり、`Contact [MASK]` と表示されます。[APIガイド](api/README.md)で項目ごとのマスクとの違いを確認できます。

## 実際の API に組み込む前に

連絡先の読取例は contract、core、provider-casl、protector-json と TypeBox を使います。自由文の例は dlp と dlp-detectors のメール検査器を使います。生成と実行を1プロセスで示しています。固定した本人・所属・ポリシー参照は説明用です。クライアントの値をそのまま主体や権限に使わないでください。

HTTP での本人確認、権限の再確認、読取と必須検査の連携、監査・取引はこの2例の範囲外です。実際の API には [Gateway と Facade の組込み例](api/README.md#http-api-を登録する)、[Ticket 参照ホスト](../examples/reference-host/README.md)、[実サービスの検証手順](README.md)を参照してください。
