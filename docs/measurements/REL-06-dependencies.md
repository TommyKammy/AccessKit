# REL-06　配布用SBOM・権利表示・公開名（2026-12-22 JST）

[REL-05](REL-05-security.md)の `b07409d` を起点に、[13製品](../plan/rel-01/distribution.md)をすべて導入した場合の[配布用SBOM](REL-06-distribution.cdx.json)と[NOTICE](../../NOTICE)を作成した。13製品は `0.1.0`、`private: true` を維持。製品コード、公開API、依存、lock、審査値の変更はない。

## 公開名とスコープ

2026-12-21 23時34分UTC（翌朝JST）、POの許可を受け、[確認スクリプト](../../scripts/check-public-names.mjs)で13製品の完全な名前を[公式npm](https://registry.npmjs.org/)に匿名照会した。[結果](REL-06-names.jsonl)は13件とも404と `Not found`。ローカルで名前の重複はなく、[スコープ検索](https://registry.npmjs.org/-/v1/search?text=scope%3Aaccesskit&size=250)は0件、[組織の公開パッケージ一覧](https://registry.npmjs.org/-/org/accesskit/package)は空だった。

**公開済みの同名パッケージは見つからなかった。スコープの所有・公開権限は未確認。** 組織・利用者の公開プロフィールは両方ともHTTP 403。[npmのスコープと可視性](https://docs.npmjs.com/about-scopes/)に照らし、匿名照会から非公開名の有無、名前の取得可否、公開権限は判定しない。認証、予約、組織作成、設定変更、公開は行っていない。

- 引数なしの `node scripts/check-public-names.mjs` はローカルの候補名だけを表示する。公開前に外部照会が許可された環境で `node scripts/check-public-names.mjs --registry` を再実行する。名前・版の既存登録、通信障害や想定外応答は非ゼロ終了。0終了でも権限の確認は残る。
- REL-07で公開担当者による権限の確認手順を定め、REL-14で対象スコープ、対象13件、版、権限の証跡を照合する。衝突時は公開を止める。改名は[ADR-066](../adr/ADR-066-public-api.md)に沿ってPO判断を受け、入口、依存、利用側lock、資料と実tarballを再検証する。

## 配布範囲と再現方法

[開発・検証ガイド第3節](../README.md)の手順で、標準構成とPG付き構成の実tarballを空の利用側へ導入し、それぞれの `pnpm sbom --sbom-format cyclonedx` から[配布対象を抽出](../../scripts/release-inventory.mjs)する。製品名を起点に導入済みmanifestの依存・peerとSBOMの辺を突き合わせる。製品には実tarballのSHA-256とSHA-512、外部依存には凍結lock由来の配布アーカイブのSHA-512を記録する。生成日時、ローカルのパス、試験ホストのメタデータは出力しない。

- CycloneDX 1.7 の構成要素は32件。13製品と外部依存19件で、集約ルートから製品への13辺、製品と外部依存の間および各集合内に35辺。保存済みの1.7 JSON Schemaで構造を検証した。追加のformat検査は行っていない。
- 外部19件は直接依存6件、ホストが用意するKysely 1件、推移依存12件。Gatewayの任意peerも含む全製品の構成。個別のアプリでは採用した入口と同梱物を別途照合する。
- [DOC-17](DOC-17-review-findings.md)のR-14に対応し、両Kyselyアダプターを含めた。`@hono/node-server` と `pg` はホストだけが利用する。ビルド時のAjv、TypeScript、esbuild、試験用のPresidioとモデル、Retraced、MCPはこのグラフに入らない。[開発環境のSBOM](REL-02-workspace.cdx.json)は別に維持する。

## 依存審査と権利表示

[ADR-019](../adr/ADR-019-supply-chain-install-policy.md)に従い、[V2-24審査表](V2-24-dependencies.csv)の版、公開日時、14日経過日、保守者数、宣言ライセンス、配布アーカイブのSHA-512を使用した。外部19件は製品・標準・PG付きの3つのlockと審査時のハッシュに一致。最も新しい版の公開は11月30日UTC、保守者1名は審査時点で12件。

2026-12-21 23時35分UTC、公開依存19件のメタデータとアーカイブを公式npmから再取得した。全件で公開日時、保守者数、宣言ライセンスが[前回](V2-24-workspace.md)と同じで、14日経過済み。非推奨指定なし。再計算したSHA-512と登録integrity、配布用SBOMが一致した。[GitHub Advisory Database](https://github.com/advisories)でnpmの名前と版を照合した。reviewedは[撤回済みの1件](https://github.com/advisories/GHSA-fc5q-39xc-vjpf)、unreviewed・malwareは各0件。有効な該当は照会時点で0件。開発用の依存全体の再審査は含めていない。

公式配布物のライセンスとNOTICE計25ファイルの本文・出典を照合した。[MIT](https://opensource.org/license/mit)、[BSD-2-Clause](https://opensource.org/license/bsd-2-clause)、[Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0)を参照。Apacheの同梱文は空白を除き公式の第1〜9節と一致し、ライセンスの適用例を示す付録は含まない。

| 対象 | 確認した内容と配布時の扱い |
|---|---|
| 製品13件 | 各tarballに入る[MIT LICENSE](../../LICENSE)の本文と著作権表示をルートと照合。外部依存は別途導入する。依存を結合した試験用bundleは配布しない。初回のファイル許可リストを維持し、集約したNOTICEとSBOMをリポジトリで提供する。公開候補で再生成し、同じ版の付属資料として扱う。 |
| MIT 13件 | 許諾文・著作権表示・免責文を収録。`libphonenumber-js` は宣言がMITだが、同梱の `LICENSE.Apache` も収録した。 |
| BSD-2-Clause 2件 | `boundary` と `structured-source` は `LICENSE.BSD` に加え、READMEとJSの著作権表示を保持。`boundary` の `LICENSE.LIBCXX` も収録した。 |
| Apache-2.0 4件 | CASL経由の `@ucast/core`、`js`、`mongo`、`mongo2js` の各LICENSEとNOTICEを照合した。同じ本文には全出典名を付け、行末空白と改行を整えて一度だけ収録した。 |

[NOTICE内のApache License 2.0](../../NOTICE)第4節に沿い、上流コードを含む形で再配布する場合はライセンス本文、変更ファイルへの明示、該当する原著作権・特許・商標・帰属表示とNOTICEの引継ぎを確認する。今回のtarballに上流コードを取り込む変更はない。同梱方法やモデルの扱いを変更する場合は、この記録を流用せず対象を再審査する。

## 回帰検証

macOS arm64、Node 26.13.0、pnpm 12.23.0、TypeScript 6.0.3、使い捨てPostgreSQL 17.12 UTF8。各系列は別の展開先で `pnpm install --offline --frozen-lockfile --ignore-scripts` から実行した。実サービス・PG・配布検査のGit treeは `9da08cef072b509ddfc3ab71737c3b6c9bb82ba6`。公開名の確認スクリプトとオフライン試験だけを追加した `088ad06e0e8a414d5178c7a3a31161324dce7dfb` で両seedの単体試験を再実行した。その後の変更は記録と計画だけ。

| AK_SEED / AK_RUNS | test | test:postgres | 同コマンドのGate | 生成HTTP | 更新確定 |
|---|---:|---:|---:|---:|---:|
| 20261203 / 2,000 | 934 | 179 | 4 | 2,000 | 52 |
| 20261220 / 500 | 934 | 179 | 4 | 2,000 | 67 |

表の失敗・取消・省略は0件。生成HTTPはGateの内数。

- `pnpm run build`、`pnpm run test`、`pnpm run test:postgres` で型、生成、依存境界、[グラフ・審査表・NOTICE](../../test/scripts/release-inventory.test.mjs)、[公開名の応答区分](../../test/scripts/public-names.test.mjs)と既存の回帰を確認。別途、辺の欠落、構成要素の重複、梱包の差替え、製品LICENSE不一致、依存LICENSE欠落、未審査ライセンスの6条件を注入し、すべて拒否を確認した。
- `pnpm run test:presidio` と `pnpm run test:ticket` を分離実行。新規起動、両サービス再起動2回、Analyzer単独、Anonymizer単独の初回Contactページは163、129、131、142、123 ms。初回一覧と詳細はすべて200。検査先停止時の更新取消、照会・再送と監査配送も合格。
- `pnpm run package:check` の標準・PG付き、[照合処理](../../scripts/check-distribution.mjs)が合格。Quickstart、Gateway単体、Web 9単位、24 bundle、TicketとProjectを確認。13梱包と利用側lock 3件は[REL-02](REL-02-boundaries.md)と同一。開発用SBOMの59コンポーネントと依存グラフも一致した。
- 両構成から生成した配布用SBOMとNOTICEは、それぞれ保存版とバイト単位で一致。SHA-256は次のとおり。

```text
eb30eaf59ad7169aa61725b449202a8372eb936e447764535e8b267b1fc5268a  REL-06-distribution.cdx.json
89cb0d341cb3a355d0b1572f4294759c62ce4f0ebb5a80dde0aa8f0e1deae1f6  NOTICE
```

旧資料、保証照合表、凍結29件は照合済み。GitHub Actions、正式性能試験、実ホスト観測、独立レビュー、公開は行っていない。公開候補では同一コミットで再生成し、差異が出たら配布を止め、依存・lock・審査値・権利表示を同じ候補に揃えて再検証する。
