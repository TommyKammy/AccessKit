# V2-24　製品workspaceと利用側lockの再審査（2026-12-21 JST）

[作業手順](../plan/v2-24/workspace.md)に沿って、製品のビルド・依存境界と実tarballの検証をルートに集約した。起点はV2-23の `9bef3ed16007fb7da5126f2b5c4b64bbcc11246a`。候補のGit treeは `packages` が `b674078984f6c09aa0a4e1e4a9ee3e2b151568b7`、`scripts` が `0ea8b2331148a755a56fbdcc83db197c525f859b`、`test` が `8798f8aa2703bbcfdc17166677f5d8c858f685f`。公開入口・認可・保護・監査の契約に変更なし。

## 製品の依存（ADR-019、Q03）

ルートの `pnpm-lock.yaml` は起点と同じSHA-256 `3d0f4eed53eaa773e7e5ede65fe12040558a4f32ffdc401660e92e557f6495f3`。製品13単位、参照ホスト、ルートの15 importerを確認した。旧workspaceのlockは統合版の解決に使用していない。製品のCASL 7.1.3、jose 6.2.19、Hono 4.13.23、Node adapter 2.1.11、Kysely 0.29.9、pg 8.23.1などの固定版を維持した。

- [審査表](V2-24-dependencies.csv)は公開npmの製品・開発・任意依存69件とpnpm関連17件。2026-12-21 10時53分UTCを経過日数の基準とした。各版について[公式npm](https://registry.npmjs.org/)の公開日時と登録integrity、公式配布アーカイブから再計算したSHA-512、lockを照合。86件すべて一致し、公開から336時間以上経過。最も新しい公開は11月30日UTCのjose。非推奨指定0件。保守者1名のものが57件。宣言はMIT 76、Apache-2.0 5、BSD-2-Clause 2、ISC 2、BSD-3-Clause 1。
- [GitHub Advisory Database](https://github.com/advisories)に公開npm名と版を35・35・16件に分けてreviewed・unreviewed・malwareを照会した。reviewedの1件はpicomatch 4.0.7に対する[撤回済みの勧告](https://github.com/advisories/GHSA-fc5q-39xc-vjpf)（11月18日UTC撤回）。有効な該当は0件。公式npmのbulk照会にも公開86件だけを渡し、応答は空。照会時点の公開情報に限る。
- [CycloneDX 1.7](V2-24-sbom.cdx.json) は `pnpm sbom --lockfile-only --sbom-format cyclonedx` を起点に、参照ホストとpnpmのツールグラフを補い、[各製品の依存とpeer](../../scripts/sbom.mjs)、登録ライセンスと配布物のハッシュを反映した。スキーマ照合済み。ルートを含む101ノードに到達、142辺。通常の `pnpm run sbom:workspace` はこの環境で57コンポーネント。全OS用任意依存、ホスト、ツールを含めた上記審査用と範囲が異なる。コンテナやActionsの内部は対象外。配布版の権利表示とSBOMの最終確認はREL-06。

## 利用側

[3構成のテンプレート](../../test/consumer/locks/)をオフラインで提案生成した。各候補のpnpm用文書は製品lockと同じ。アプリ側の公開依存はすべて製品lockの部分集合で、`packages` と `snapshots` の対応する全エントリが一致した。別環境の提案生成でも3ファイルと審査値が一致。製品lockとGateway用テンプレートを一時コピーで個別に変更した2試行は、どちらもハッシュ不一致でインストール前に停止した。

| 利用側 | ローカルtarball | 外部依存（pnpmを除く） | 実際に導入したlockのSHA-256 |
|---|---:|---:|---|
| Gateway単独 | 2 | 2 | `f505ce5b44fb10227d2422e242f6de1b3a79379f473f3e34fc45de91e970a41c` |
| 通常 | 13 | 20 | `ca34a08bfa085e78e846360bdd6c83dc9aa9669b5a4402aa69188cb89a04bb2e` |
| PostgreSQL | 13 | 34 | `52a4c4ab59337f4129ca547115334d147f8abe2968a6c458f05df8ddd8f613d7` |

上表は実tarballのハッシュを埋めた後の値。再ビルド可能な[審査値](../../test/consumer/locks/review.json)はローカルtarballのハッシュ部分だけを固定記号に置換し、manifestなども含めて計算する。

## 統合先の検証

macOS arm64、Node 26.13.0、pnpm 12.23.0。作業ツリーの一時コピーから `v2/`、`comparison/v2-04/`、`integration/ticket/` を退避した。通常・配布用と実サービス用を分け、`pnpm install --offline --frozen-lockfile --ignore-scripts`。seed 20261203、通常2,000回。専用PG 17.12とローカルPresidio、合成データを使った。再実行分は重複集計していない。

| 検証 | 結果 |
|---|---|
| `pnpm run test` | 型・生成・境界と899件合格、省略0。[設定・lockの5件](../../test/scripts/workspace.test.mjs)と[ソース境界の1件](../../test/scripts/check-boundaries.test.mjs)を追加 |
| `pnpm run test:postgres` | 178件と別クラスタのGate 4件合格、省略0。生成2,000件中、詳細402、一覧407、PATCH 381、パス397、クエリ413。業務更新52件 |
| `pnpm run test:presidio` | readiness 6件。冷起動、両方の再起動2回、個別再起動各1回で毎回一覧・詳細200、Analyzer 31、Anonymizer 20、監査2件。検出・非検出各3、応答不正・期限・停止各2、監査8件。Projectの取消も合格 |
| `pnpm run test:ticket` | 実Presidioで詳細4判断、一覧途中の拒否と障害、更新の取消・再起動・受領証のみの再送と配送に合格 |
| `pnpm run package:check -- --offline` と `--ticket-postgres` 追加時 | 両方とも13 tarball、25 bundle、型、実行、Gateway単独が合格。PGありではTicketとProjectの実HTTP・配送、分類変更も確認 |

型参照を含む循環検査で、Gateway公開入口に認証・登録から型参照が戻っていた。共有型を [route-types.ts](../../packages/gateway/src/route-types.ts) に分離した。初回の通常試験はimport順により説明コメントが宣言ファイルに移り1件失敗。既存の判定を維持し、先頭の実行時importにコメントを戻し、新しい宣言ファイルも検査対象に加えて合格した。既存のGateway実行用JSは移動前後で同一、新しい型専用JSは空のexportのみ。

[Web動作試験](V2-12-web-smoke.md)は上記通常利用側を `--keep` で保持して実施。凍結fixtureをコピーし、`readRoute` のimportを `@accesskit/gateway/facade` に変更、独立したfacadeを期待集合から除いた。Nodeとworkerd 1.20261203.1（互換日2026-12-03、互換フラグなし）で合格し、bundle入力は製品7単位。workerd実行ファイルだけは別の旧環境を使用。これは合成認証による部分試験で、[V2-25のWeb全項目](../plan/v2-12/runtime-matrix.md)の完了は未判定。

## 移植元・撤回と残件

- 独立した旧workspaceでNode 22.12.0、PG 16、ローカルPresidio、seed 20261220、通常500・Gate 2,000。型・境界、5単位の配布とNode・workerd、単体123件、Python 5件、起動5条件、live 24件、Gate 7件が合格。単体の省略1件は実PGで別実行。生成は許可57、拒否1,899、障害44。`bash comparison/v2-04/run.sh` は19件中一致9件、[説明済みの差](../plan/v2-22/guarantees.md)10件。
- 起点 `9bef3ed` を別環境に展開してfrozen install、ビルド、境界検査、Gateway 16件に合格。凍結パック29件のSHA-256とV2-22の照合表を確認。旧配置削除後の履歴復元と撤回はV2-26で再確認する。
- 作業ツリーの `pnpm run bench` と `pnpm run bench:dlp` は各3回とも標準予算内。正式比較や性能の追加追求は行わず、旧Week 6はG3未達・G5未観測のNO-GOを維持。Linux CI、独立レビュー、実ホスト観測、公開は未実施。V2-25で現行CIの置換範囲を確認する。
