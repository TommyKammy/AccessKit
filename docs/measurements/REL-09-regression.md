# REL-09　0.1.0検証候補の固定と回帰結果

2026-12-22 JST。[ADR-064第4節](../adr/ADR-064-first-release-policy.md)の判定に使うローカル回帰の記録。**検証対象はREL-08のコミット。** 本記録、照合表と[引継ぎ手順](../plan/rel-09/README.md)は対象外。製品、公開API、依存、検査基準を変更していない。

## 固定した対象

| 項目 | 識別値・根拠 |
|---|---|
| commit | `80ec071c4ea72ef9b491b4a6c540e0c195deac59` |
| tree | `506f208b7f7682d7ceab723a439ebd697da5268f` |
| 製品lock SHA-256 | `8f204a84995fd16e7f9aaca9df145a8256bea5908ac01673bc1ed953ad6ff896` |
| 入力 | [CI、設定、製品lock、許可リスト、利用側3構成のテンプレート・審査値、公開面、NOTICEのSHA-256](REL-09-inputs.sha256) |
| 配布対象 | [13製品の順序と版、梱包13件、実行時lock 3件、配布用SBOMとNOTICEのSHA-256](REL-09-archives.md)。候補用 `checked.txt` のSHA-256は `67adced59cfcc2aa577d56e40aea544fbce2fb1576a95cd8785e7c68222e5c3d` |
| 実行環境 | macOS arm64、Node 26.13.0、pnpm 12.23.0、TypeScript 6.0.3、esbuild 0.28.2、workerd 1.20261203.1。使い捨てPostgreSQL 17.12 UTF8と実Presidio。イメージのdigestは[CI](../../.github/workflows/ci.yml)と[Compose](../../integration/presidio/compose.yml)で固定 |

実サービス、単体、実PG、配布、予算検査を別々の新規ローカルチェックアウトで実行した。各系列の開始時と終了時にHEAD、tree、作業ツリー、入力13件、ツール版とCI指定の旧6パスの不在を照合。導入は `pnpm install --offline --frozen-lockfile --ignore-scripts`。実サービスは他系列より先に、予算検査は他系列の終了後に実行した。

## 通常・追加seed

`pnpm run build` 後、各行の環境変数で `pnpm run test` と `pnpm run test:postgres` を実行。前者は型、生成、13製品の依存境界を含む。後者は通常の実PG試験後に別クラスタでGateを実行する。生成HTTPはGateの内数。各系列の失敗・取消・省略は0件。

| AK_SEED | AK_RUNS | 通常 | 実PG | Gate | 生成HTTP | 許可 | 拒否 | 予期した503 | PATCH確定 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 20261203 | 2,000 | 940 | 179 | 4 | 2,000 | 960 | 972 | 68 | 52 |
| 20261220 | 500 | 940 | 179 | 4 | 2,000 | 909 | 1,025 | 66 | 67 |

[生成試験](../../test/gate/ticket.pg.mjs)は各seed最低2,000件。本人HTTPの詳細、一覧、PATCH、受領証照会2形式で正当な許可と拒否がいずれも発生した。期待ステータス、応答、検査した文字列と順序、業務版、決定監査、受領証と成功イベントを照合。試験範囲で誤許可、越境、権限外更新、未検査原文の配送を示す差異は各0件。生成側の検査器は制御した応答を使用した。

## 受入条件と証跡

| ADR-064第4節 | 今回の確認と残件 |
|---|---|
| 構成と再利用 | 旧配置なしでビルド・生成。Gateで[実列の分類登録前後](../../test/gate/stored-column.pg.mjs)を確認。PG付きの通常・候補梱包でTicketとProjectのHTTP、配送、Projectの分類変更を確認 |
| 契約と保護 | 上表、固定19件、5経路の失効・保存障害と復旧を確認。[保証照合表](../plan/v2-22/guarantees.md)と[移植試験](../plan/v2-23/migration.md)に対応。`node docs/plan/v2-22/check.mjs` で受入51行と保留項目を含む対応を照合。対象外の保証は合格に含めない |
| 結合と復旧 | [実PG試験](../../packages/plan-kysely/test/ticket-write.pg.mjs)でI03・I06、INV-11・14・15の失効・更新取消、確定応答喪失、配送再開・重複排除を検証。両seedで5経路停止、進行中の更新、cursor失効、停止中配送と再開も合格。実検査の結果は下記 |
| 性能と検査予算 | 通常のCI予算検査と正式HTTP測定を分ける。REL-11の同等性、Linux x64での正式性能・障害試験は未実施 |
| 配布 | 下記4構成を検証。REL-10で利用側の条件を確定する。今回の依存監査はスコープ権限、名前の再確認、公開承認を含まない |
| レビューと説明 | `node docs/history/check.mjs` と凍結パックの `shasum -a 256 -c MANIFEST.sha256`（29件）が合格。[復旧手順](../plan/rel-08/recovery.md)の原本照合を使用。独立レビュー、リリースノート、非公開窓口の開設・受付確認は未完了 |

### 実Presidio

`pnpm run test:presidio`、`pnpm run test:ticket` の順で実行した。起動準備の検査6件が合格。新規起動、両サービス再起動2回、Analyzer単独、Anonymizer単独の順で最初のContactページは165、168、95、149、138 ms。全条件で初回のTicket一覧・詳細は200、Analyzer 31回、Anonymizer 20回、決定監査2件。初回要求の再試行はない。

英語の検出・非検出各3件、不正応答・期限・停止各2件、監査8件を確認。Projectの一覧マスク・検出・更新取消、Ticketの詳細・一覧・PATCH、検査停止時の取消、再起動後の受領証再送・配送も合格。初回要求の時間から正式なp95を判定しない。

### 依存と実tarball

- [V2-24の86件](V2-24-dependencies.csv)と製品lockの版・SHA-512を照合。pnpm用17件と開発・製品用75件の計92件は[workerd関係6件を追加したV2-25](V2-25-ci.md)の `9ab6c75` と外部のpackages・snapshotsが一致した。利用側の該当部分も製品lockの部分集合で、標準20件、PG付き34件、Gateway単体2件。pnpm用の文書は共通。
- `pnpm audit --json`（公式npm）は照会時点で92件、全重大度0件。`pnpm run sbom:workspace` の59コンポーネントと依存グラフは[REL-02](REL-02-workspace.cdx.json)と一致。開発環境に導入された構成と全OS分を含むlockの件数は区別する。
- [開発ガイド第3節](../README.md)と[REL-07第2節](../plan/rel-07/publication.md)に沿って `pnpm run package:check -- --offline` の通常と候補、各標準・PG付きで計4回。`node scripts/check-distribution.mjs` で構成間を照合。Quickstart、Gateway単体、20入口・実行時128件・型229件、24 bundle、NodeとworkerdでWeb対象9単位を確認した。
- 通常の13梱包と実行時lock 3件は[REL-02](REL-02-boundaries.md)、候補の18ハッシュは[REL-07](REL-07-preflight.md)と一致。候補のSBOMは[REL-06](REL-06-distribution.cdx.json)と13製品の梱包ハッシュだけが異なり、外部19件と依存関係は一致した。

### CIの予算検査

`pnpm run bench` と `pnpm run bench:dlp` を順番に実行。各3回、標準設定1,000サンプルで、前者7シナリオと後者30シナリオの失敗は0件。性能・メモリとDLPの既定予算を満たした。3回で最大のp95は認可の固定条件0.0318 ms、動的条件を含む場合0.0506 ms、10 KiBの投影0.0140 ms。これらは部品単位の測定で、HTTP経路のp95増分や実Presidioの検査時間は評価していない。

## 照合手順の動作確認

[引継ぎ用コマンド](../plan/rel-09/README.md)を別の空ディレクトリで実行し、導入前後の `--inputs` とREL-07形式の保存先に対する `--artifacts` が合格した。原本の複製で以下の16条件を個別に確認した。

| 条件 | 結果 |
|---|---|
| 引数なし、保存先の指定漏れ | 2件とも使い方を表示し終了2 |
| 未導入での梱包検査、別コミット、未追跡ファイル、製品lockの変更、許可リストのステージ済み変更 | 5件とも原因を表示し終了1 |
| 保存先の照合結果、入力ハッシュ一覧、コミット、各構成の報告、標準のNOTICE、PG付きのSBOM、各構成のtarballを個別に変更 | 9件とも終了1。原本どおりに戻した後は終了0 |

最初の演習では検証用チェックアウトにTypeScriptを導入しておらず、梱包確認がモジュール読込みで停止した。依存不足を明示する検査を加え、凍結インストール後に正常系の成功を確認した上で、停止理由も含めて再検証した。初回の読込み失敗を差異検出の合格件数に含めていない。

## 判定の範囲

この回帰は[統合CI](../plan/v2-25/ci.md)の通常・追加seedをローカルで実行したもの。GitHub Actionsと夜間の2万回設定は実行していない。配布用の保存先は演習用の一時領域。公開用の保管原本には指定していない。

[REL-10](../plan/first-release.md)では利用側の検証結果を配布要件ごとに照合する。REL-11では[正式測定の条件](../plan/v2-23/migration.md)を先に確定する。追加最適化の保留と旧Week 6のNO-GOを維持する。独立レビュー、[非公開窓口](../../SECURITY.md)の開設、名前とスコープ権限の再確認なども残る。今回の結果だけで公開可否を判定しない。実ホスト観測、外部への告知、公開は行っていない。
