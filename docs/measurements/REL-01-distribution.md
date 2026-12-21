# REL-01　配布仕様のローカル検証（2026-12-22 JST）

[PR #107](https://github.com/TommyKammy/AccessKit/pull/107) をマージした `b0c8e83011a041825922fd29b6d96fc3a5980072` が起点。先端 `3e2d21a` とマージ後のGit treeが一致し、[PR](https://github.com/TommyKammy/AccessKit/actions/runs/50911717393)・[main](https://github.com/TommyKammy/AccessKit/actions/runs/50913906222) ともに6ジョブと集約が成功した。以下はマージ後に実施した[REL-01の配布仕様](../plan/rel-01/distribution.md)の検証記録。

## 検証対象

- 13単位の版は `0.1.0`、Node範囲は `>=26.13.0 <27`。製品の実装差分はprovider-caslのパッケージ版。実tarballを利用する認可試験で `@accesskit/provider-casl@0.1.0+@casl/ability@7.1.3` を確認した。ルート・参照ホストを含め公開防止を維持した。
- 製品lockのSHA-256は `0840527f395be327117a4e1212ebca586641893b7828155d4455bf1285ed14f1`。起点との差分なし。
- `pnpm run package:check -- --offline --prepare-lock` で導入前に3構成を作成。旧テンプレート中のローカル製品版、アーカイブ名・参照、peer、Node範囲を新仕様に置換した結果と各候補が全文一致。外部の版・integrity・依存先の差分なし。標準とPG付きは13件ずつ、Gateway単体は2件のローカルアーカイブを確認し、[テンプレートと審査値](../../test/consumer/locks/)を更新した。
- 初回の通常seedで921件中1件失敗。V2-18の記録は `0.0.0` で、現在の `@accesskit/audit@0.1.0` を解決できなかった。過去の記録を保持し、`pnpm run sbom:workspace` で[今回の導入分](REL-01-workspace.cdx.json)を生成した。対象59コンポーネント中、製品13単位を版込みで照合し、各単位の依存・peerの突合を維持した。別の空環境でもコンポーネントと依存グラフは一致した。全環境の依存審査と配布版のSBOM作成はREL-06で行う。

## 再検証

macOS arm64、Node 26.13.0、pnpm 12.23.0、使い捨てPostgreSQL 17.12 UTF8。[開発ガイド](../README.md)の試験を、Git履歴・ビルド出力・導入済み依存がない別々の展開先で実行した。全構成で `pnpm install --offline --frozen-lockfile --ignore-scripts` を使った。

- `pnpm run test` は型、生成、依存境界と[配布仕様の回帰試験](../../test/scripts/product-manifest.test.mjs)を含む。別コピーでGatewayの任意peer指定を1件除き、Facadeの型を本体に向けたところ、workspaceと実tarballの両検査がそれぞれ2件を検出した。配布検査は利用側に導入する前に停止した。
- `pnpm run test:presidio` と `pnpm run test:ticket` が合格。実Presidioで起動・再起動5条件の初回一覧と詳細が200。ProjectとTicketの検出、途中の拒否、停止時の取消、再送・配送を確認した。
- `pnpm run package:check` を `--offline` と `--offline --ticket-postgres` で実行。各13梱包・25 bundle・Web 9単位、22入口の実行・型解決、Gateway単体の型と実行が合格。PG付きでTicketとProjectの実HTTP、分類変更と配送を確認した。
- `node docs/history/check.mjs`、`node docs/plan/v2-22/check.mjs` と凍結29件の照合が合格。

| AK_SEED / AK_RUNS | test | test:postgres | 同コマンドのGate | 生成HTTP | 更新確定 |
|---|---:|---:|---:|---:|---:|
| 20261203 / 2,000 | 921 | 179 | 4 | 2,000 | 52 |
| 20261220 / 500 | 921 | 179 | 4 | 2,000 | 67 |

再検証時の失敗・省略は両系列とも0件。生成HTTPはGateの内数。以下は `node scripts/check-distribution.mjs` で照合した実行時lockとtarballのSHA-256。標準とPG付きで全13梱包のハッシュが一致した。


```
e64a713ffb350d3d924b731b7e83fee9b932bc6a19a32fe1837cf36fc0b42407  standard
40c813282b8504d2da26efe5ea6d6c4b8acc0d4fdf84d21a66508359e7cb4db1  postgres
983262371a17867ee8eb4a498c4a04dc7efab22f85bba0a44d15d02d7623231b  gateway-only
ba0ac04ed221dd9236af0718b77e34b0601e0f493de48355d581f894faa57327  @accesskit/audit
fe29290764f29e5c535126d0419e0bc1f918e42c12d82f972db2d066b7040b60  @accesskit/audit-kysely
a02e3c052c263e79a2f46f40cf7c02f11be020426bd3fff6fea7e563a30b937d  @accesskit/contract
3dda237b813c10c6d1b27541afc1afd52f34004568f9988bccc6a2a6f11b03ba  @accesskit/core
4ccaabe5375ae2a761f85954d91b78155016f7d50ba397f2e103231d60235f21  @accesskit/dlp
ad709250abc30d2b14c5f1ddb900e5fd9fc5803914bfcfaab9e6691024ce3a64  @accesskit/dlp-detectors
14aac615cffe176c0f8ad3c585ca0ea7045af32d2ff50da5eba3e0650c5e1a03  @accesskit/dlp-secretlint
5c37c6489f5ffb2d1e4d05dd4e79d657c2b58de4e82308748ad5d3b8abb249b6  @accesskit/enforcement
a53c23fd165e9adf9b59d746cbbf1e1ece350e19939055c39c2633d8108fd744  @accesskit/gateway
97501ce8321a9f4e6fc615e46f1443b67903c16a1f606a904692bdc02dbe0f1e  @accesskit/identity-jose
d24830f6693af03cec5f41726d9e3afed2d24a140bc76c36c887f278d06f846c  @accesskit/plan-kysely
260b25fd50a280ad671ff50f57eeafda327d56b769a28073a4693fa46f30033b  @accesskit/protector-json
470ee6e651afe32fb87ff8d5ba6bbad582c59afd254e6fa78a0be6aebc8c99e2  @accesskit/provider-casl
```

## 残る作業

非公開tarballの `audit/retraced` と `dlp-detectors/offsets` は初回の予定に含めていない。REL-02で保留入口、内部機能の混入、公開名と宣言の一致を確認する。次いでREL-03でQuickstartを再現する。今回の検証にREL-01のGitHub Actions、性能計測、公開名の外部照会、独立レビュー、公開判定、タグ、公開操作、実ホスト観測は含まない。
