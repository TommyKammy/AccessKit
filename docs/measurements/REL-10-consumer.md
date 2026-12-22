# REL-10　実tarballの利用側検証

2026-12-22 JST。**固定候補 `80ec071c4ea72ef9b491b4a6c540e0c195deac59` のローカル利用側検証は合格。** [ADR-064第4節](../adr/ADR-064-first-release-policy.md)の構成・再利用と配布に関する証跡。製品、公開API、依存、lock、候補の梱包処理と試験基準は変更していない。引継ぎ用の検査と記録は候補の外に置いた。

## 対象と再現

- [REL-09の入力](REL-09-inputs.sha256)と[13梱包・3つの実行時lock・配布用SBOM・NOTICE](REL-09-archives.md)を固定。macOS arm64、Node 26.13.0、pnpm 12.23.0、TypeScript 6.0.3、esbuild 0.28.2、workerd 1.20261203.1、使い捨てPostgreSQL 17.12 UTF8。NodeとPGの下限・採用版はそれぞれ同じ。
- [新規チェックアウトの手順](../plan/rel-09/README.md)で `--inputs`、`pnpm install --offline --frozen-lockfile --ignore-scripts`、保存済み候補に対する `--artifacts` を実行。[通常の配布検査](../README.md)と[候補の再作成](../plan/rel-07/publication.md)で `pnpm run package:check -- --offline` の通常・候補を各標準・PG付きで計4回実行。`node scripts/check-distribution.mjs` で通常と候補を分けて照合した。全構成で失敗なし。
- 再作成した候補も `--artifacts` が合格し、両保存先を `diff -qr` で比較して差分なし。候補の報告ファイルのSHA-256は標準 `b237fd78eefd819e06ae9f509c68895a0b79d369eab17588ac2ef1081561917d`、PG付き `c876fd2447aa4530edd9d11f8dd3b4d17441e69f795f329483ffcb0c1e226409`。
- [再導入手順](../plan/rel-10/README.md)で保存版・再作成版をそれぞれ検査。[結果JSON](REL-10-peers.json)は同一。以下は構成ごとの件数で、反復分やREL-09の結果は加算しない。

## 導入した実物とpeer

| 利用側 | 製品数 | ファイル数 | 同じ実体を参照したpeerの組数 | 実行範囲 |
|---|---:|---:|---:|---|
| 標準 | 13 | 176 | 15 | 全入口、型、Quickstart、Web、Ticket・Projectの生成と読込み |
| PG付き | 13 | 176 | 15 | 標準に加えて実HTTP、分類変更、受領証、監査配送 |
| Gateway単体 | 2 | 40 | 1 | Gateway本体・json・upstreamの型と読込み、任意peerの不在とFacadeの読込み拒否 |

[再導入検査](../plan/rel-10/consume.mjs)では13製品を再ビルドせず、審査済みの各lockに保存したtarballのintegrityを反映した。全ファイルの相対パスと内容が導入前後で一致した。標準・PG付きでは7種類のpeerを参照する15組について、ESMで解決したパスと利用側の実体が一致した。特にcoreは5製品が共有し、plan-kyselyとaudit-kyselyはホストのKysely 0.29.9を共有した。Gateway単体にはidentity-joseを含め、core・enforcement・protector-jsonがない状態で3入口を利用できた。Facadeは不足したpeerの読込みで停止した。

### 差異を検出する確認

保存先の複製で標準のGateway梱包・標準報告・PG付きNOTICE・PG付きSBOMを1件ずつ変更し、4件とも再導入前に停止した。さらに検査スクリプトの一時コピーで導入直後のアプリ側のcoreだけを同一内容の別実体に置き換え、参照先の分裂で停止することを確認した。別実体に余分なファイルを加えた場合とLICENSEの内容を変更した場合も、それぞれファイル照合で停止した。7件とも成功結果の出力はなかった。元の候補・保管物・依存キャッシュは変更していない。

## 利用側の試験と判定根拠

| 項目 | 実行結果 |
|---|---|
| 公開境界 | [公開一覧](../../test/consumer/public-surface.json)と[実行時検査](../../test/consumer/app.mjs)・[型宣言](../../scripts/public-surface.mjs)が20入口、実行時128件、型229件で一致。NodeNextのstrict、`skipLibCheck: false` で2構成の型検査に合格。内部経路、試験用封印、[保留2入口](../adr/ADR-071-preview-export-boundaries.md)は公開面に含まれない |
| 認可と保護 | 凍結した認可32件を実行し、投影・封印・強制処理・取消を各7件、更新を1件確認。providerの版は `@accesskit/provider-casl@0.1.0+@casl/ability@7.1.3` |
| Quickstart | [手順](../quickstart.md)の `pnpm run quickstart -- --offline` を別途実行。表示されたアプリで部分マスク、別テナント拒否、サンプル変更後のマスクを確認。設定不正は終了1、標準出力なし、標準エラーは `POLICY_SETUP_FAILED` のみ。自由文の例は `Contact [MASK]` |
| Webとbundle | [Web対象9単位](../../test/consumer/web.mjs)をNodeのESM、ブラウザ向けbundle、workerd（互換日2026-12-03、互換フラグなし）で確認。24 bundleの依存境界に合格。gzip実測値と上限はcore-authz 10,523 / 20,480、authz-profile 17,048 / 61,440、json-protection-profile 28,564 / 102,400 bytes |
| 生成契約 | [配布検査](../../scripts/package-check.mjs)でTicket・Projectの既存生成物を一時アプリから取り除き、再生成結果が保存版と一致。生成スクリプトと定義を外して実行。通常梱包と候補梱包で、同じ構成の利用側試験結果とbundle検査結果が一致 |
| [Ticket](../../test/consumer/ticket.mjs) | 実HTTPで詳細・一覧・PATCH、受領証照会2形式を確認。項目拒否の決定監査、同内容再送、操作ID競合と期待版競合を確認。受領証1件、成功イベントの配送1件 |
| [Project](../../examples/reference-host/test/project-cases.mjs) | `billing_code` の分類変更で旧cursorを拒否。開示からの除外、混在PATCHの全体拒否、旧操作の受領証と現行投影、決定監査への反映を確認。業務版3、受領証2件、成功イベントの配送2件 |

## 留保

[REL-09の回帰](REL-09-regression.md)から通常・追加seed、実Presidio、予算検査と依存監査の証拠を引き継いだ。今回の利用側試験では検査器と監査受信先は合成で、実サービスの検証件数に加えない。旧資料、保証照合表、凍結29件を再照合した。

[実行環境表](../plan/v2-12/runtime-matrix.md)のLinux x64、GitHub Actions、実ブラウザ、実レジストリからの導入は今回未実施。公開名・権限の再確認、報告窓口、正式性能・障害試験、独立レビューと公開判断が残る。実ホストや外部サービスへの接続、公開は行っていない。次は[REL-11](../plan/first-release.md)で比較条件を固定する。
