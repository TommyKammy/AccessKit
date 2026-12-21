# V2-02 | v2の固定依存の是正と再審査

2026-12-20 JST　[ADR-061](../adr/ADR-061-staged-v2-integration.md) 段階1の準備　[ADR-019](../adr/ADR-019-supply-chain-install-policy.md)・Q01・S19

**npm依存の再審査は合格。** [V2-01](V2-01-intake.md)で保留した範囲指定、公開後14日の待機、公開勧告への該当、配布物の利用側の再現性を是正した。例外適用なし。既存製品の実装、依存、CIは維持し、変更は移設前のv2で検証した。

- 入力141件の一覧のSHA-256　`947e1de37c1145ad74fa8923ac9e82bd835f2bffd5a2c5102cc5cac8260128a8`
- v2 lockfileのSHA-256　`5c8d9b779c58109d21d112cfdeb68fd72d4d9418c4b9cd27cc0fdd2b4d6485ad`
- 証拠　[42宣言](V2-02-declarations.csv)・[171件の審査表](V2-02-dependencies.csv)・[CycloneDX SBOM](V2-02-candidate.cdx.json)・[移設対象153件](V2-02-files.csv)
- v2側の記録　`docs/measurements/2026-12-20-v2-02.md`、同名の `-inputs.sha256` と `-startup.json`

## 変更した版

8個のmanifestにある外部依存15パッケージの42宣言を固定した。通常20、開発17、peer 3の範囲指定を解消し、既に固定だった2宣言も確認した。固定版171件のうち変更は次の14件。残る157件の版は維持した。

| 対象 | 変更前 | 変更後 | 件数 |
|---|---|---|---:|
| @hono/node-server | 1.19.20 | 2.1.11 | 1 |
| @modelcontextprotocol/sdk | 1.32.3 | 1.32.2 | 1 |
| hono | 4.13.27 | 4.13.23 | 1 |
| jose | 6.3.1 | 6.3.0 | 1 |
| @types/node | 22.20.8 | 22.20.7 | 1 |
| tsx | 4.23.16 | 4.23.15 | 1 |
| workerdとOS別配布物5件 | 1.20261217.1 | 1.20261203.1 | 6 |
| express-rate-limit（間接） | 8.7.6 | 8.7.5 | 1 |
| qs（間接） | 6.17.2 | 6.17.1 | 1 |

[勧告 GHSA-rmxm-3fg6-px4f](https://github.com/advisories/GHSA-rmxm-3fg6-px4f)の該当版は、ルート開発依存・両参照例・[MCP SDK](https://registry.npmjs.org/@modelcontextprotocol%2fsdk/1.32.2)経由・配布物利用側から外れ、2.1.11だけが残った。Honoとpgの任意peer指定は維持した。固定したpeerと異なる版を使うホストへの適用は未確認。workerd試験の互換日は2026-12-03に合わせた。以前の互換日である12月17日を今回確認したとは扱わない。

## 再審査

- 2026-12-20 21時25分21秒 JSTを基準に、[公式npmレジストリ](https://registry.npmjs.org/)から再取得した公開時刻と比較した。workspace 154件、pnpm関連17件がすべて336時間以上経過した。最も新しい版はjose 6.3.0（12月5日公開）。`minimumReleaseAge: 20160`、`onlyBuiltDependencies: []`、公式レジストリ固定と `--ignore-scripts` を適用した。
- [GitHub Advisory Database](https://docs.github.com/en/rest/security-advisories/global-advisories)にnpm名と版を指定し、reviewed、unreviewed、malwareをそれぞれ5組で照会。該当0件。公式レジストリへの `pnpm audit` も全重大度で0件（終了値0）。照会時点の公開情報による判定である。
- 全171件の登録情報とlockfileのSHA-512は一致した。変更14件は公式配布アーカイブ本体を再計算。変更のない120件についてV2-01のアーカイブ照合結果を再確認した。残る37件は別環境用でメタデータを照合した。審査表の `archive` は前回分を含む。
- ライセンス宣言はMIT 147、Apache-2.0 12、ISC 9、BSD-3-Clause 2、BSD-2-Clause 1。非推奨指定0件。登録保守者1名のものが94件。公開時は対象物に合わせて通知・同梱物を確認する。
- V2-01と同じ方法で開発・peer・optionalを含むSBOMを再作成し、[CycloneDX 1.7のスキーマ](https://cyclonedx.org/schema/bom-1.7.schema.json)と照合した。ルートのほかに外部171、製品5、参照例2。全179ノードに到達し、296本の参照先を確認した。コンテナとActionsの内部依存は対象外。

## 互換性試験

Node 22.12.0、pnpm 12.23.0、darwin/arm64。seed 20261220、通常500、Gate 2,000。以下は確定版で終了値0。

- 固定導入、型・依存境界、単体84合格（実PG 1件をliveで実施）、Python 3合格。
- 配布物5件を独立した利用側でオフライン固定導入し、Nodeとworkerdで合格。外部116件とpnpm関連17件はworkspaceと同一の版・integrity・snapshotを使用した。毎回生成する5配布物だけのハッシュを実物に合わせた。空のコピーでも利用側lockfileが一致し、宣言ハッシュと置換用の印をそれぞれ不一致にした対照試験では導入前に停止した。
- 起動5条件は全て200、計100件の実Presidio変換結果が一致。別の使い捨てPostgreSQL 16.16と実Presidioでlive 21合格。両案で実HTTPの複数列PATCHとGET、監査、Nodeリスナーの停止を確認。PG行集合317件。Gate 7合格（固定58・生成2,000件と伝播試験）。live・Gateのスキップ0。専用環境を撤去した。

## 次の境界

移設候補は入力141件と文書12件。現状維持130件、環境と候補識別の調整10件、CI移設1件、公開用文書の編集12件。実効workflowの固定と候補識別、使い捨て環境の分離、文書の公開範囲を整え、同居後に両側を再検証する。

前候補のWeek 6 NO-GOを維持する。新候補で独立レビューとWeek 6判定は未実施。v2 ADR-002に従い性能追試を行っていない。日本語・混在文の氏名の見落としは再現し、該当経路の提供は引き続き保留する。実ホスト観測、二重強制、切替、公開の判断は含めない。
