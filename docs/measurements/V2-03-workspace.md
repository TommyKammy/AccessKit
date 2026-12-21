# V2-03 | v2の独立workspaceとCI分離

> **移植時点の記録**　このページのパスと実行手順は旧構成用です。現行のチェックアウトから入力143件を照合するには [履歴の確認手順](../history/README.md) を使います。現在の検証は [開発・検証ガイド](../README.md) を参照してください。

2026-12-20 JST。対象は[ADR-061](../adr/ADR-061-staged-v2-integration.md)の段階1。**同居に必要なローカル検証に合格した。** [PR #104](https://github.com/TommyKammy/AccessKit/pull/104)の初回CIでv2の2ジョブが失敗した。2026-12-21に修正後の候補をマージした。マージ後のmainは[既存CI](https://github.com/TommyKammy/AccessKit/actions/runs/50711792563)と[v2 CI](https://github.com/TommyKammy/AccessKit/actions/runs/50711792559)の全5ジョブが成功した。既存製品のAPI・配布対象・既定経路、[INV-01〜19](../plan/v0.1/docs/12_Security_Invariants.md)は変更していない。

## 入力と出所

取込み時のGitHub `main`、ローカル `origin/main` と作業ブランチのHEADは [ab926d798ab0892f7f16d496b88c6391dfbd9f20](https://github.com/TommyKammy/AccessKit/commit/ab926d798ab0892f7f16d496b88c6391dfbd9f20) で一致した。ADR-061の比較基点から追加差分なし。以下はPR #104のレビュー指摘R-01〜R-09と関連指摘、Presidio起動時の503再発に対応した候補の内容ハッシュ。統合時にコミット、両lockfile、実効CI、検証対象を再照合する。

| SHA-256の対象 | 値 |
|---|---|
| [V2-02の移設元](V2-02-dependencies.md) | `947e1de37c1145ad74fa8923ac9e82bd835f2bffd5a2c5102cc5cac8260128a8` |
| [V2-03の候補入力143件](V2-03-inputs.sha256) | `16eb5bf6429bba45c7cdd56e71fc093f181a7f210f2c08a63d4bd3ec6e896662` |
| [既存lockfile](https://github.com/TommyKammy/AccessKit/blob/e35bfe8eca8f51d578731d7ff16960611267d0d8/pnpm-lock.yaml) | `30291262f32ed97d012c2c843c22a01fb862a250cf05cbacf4ed9bef621e224a` |
| [v2 lockfile](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/pnpm-lock.yaml) | `5c8d9b779c58109d21d112cfdeb68fd72d4d9418c4b9cd27cc0fdd2b4d6485ad` |
| [既存CI](https://github.com/TommyKammy/AccessKit/blob/e35bfe8eca8f51d578731d7ff16960611267d0d8/.github/workflows/ci.yml) | `c83768c7cf06713f8c049045c0b5fd81dbf380005ea1c740d6273930beb10b02` |
| [v2専用CI](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/.github/workflows/accesskit-v2.yml) | `d93573e7cc2c3d9c6944baa897699b8fe4522bf507739b9113bb5a4b82cdf00a` |

[選別一覧](V2-02-files.csv)の全153件を移設前後に元ファイルのSHA-256で照合した。今後は[このリポジトリのv2](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/README.md)を正本とする。元の候補と原票は出所照合用に保管する。

- 維持予定130件のうち初回移設時は128件が同一。CI修正で配布物試験と起動診断の4件も変更した。`.gitignore` は生の結果を除外し、Presidioの実試験は実行時だけ接続先を解決するよう変更した。
- 調整対象10件に環境分離と候補識別を反映した。CI 1件を移設した。文書12件のうち10件は公開用に編集し、`CLAUDE.md` とD10の比較範囲はそのまま使った。旧測定原票、依存ディレクトリ、生成物、端末設定は持ち込んでいない。
- [使い捨て環境のランナー](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/scripts/with-fixtures.ts)と[検証コピーの試験](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/test/scripts/candidate.test.ts)を新設した。計155件のうち文書12件を除く143件が識別対象。リポジトリ直下で `shasum -a 256 -c docs/measurements/V2-03-inputs.sha256` を実行し、一覧自体のSHA-256も上表と照合できる。
- 依存差分なし。V2-02の[審査表](V2-02-dependencies.csv)と[SBOM](V2-02-candidate.cdx.json)を維持した。両側ともpnpm 12.23.0、公開後14日の待機、依存スクリプト禁止を継続する。

## 分離の確認

1. `pnpm -r list --depth -1 --json` で、既存はルートと13パッケージ・参照例1件、v2は専用ルートと5パッケージ・参照例2件。共通のパッケージ名は0件。既存の製品・参照例・スクリプト・CI・設定・lockfileにGit差分なし。凍結パックのMANIFESTは29件一致、`poc/g0/` も不変。
2. 既存のみを基点から展開した空環境と、[候補識別処理](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/scripts/candidate.ts)で取り出したv2のみの空環境で、それぞれ `pnpm install --offline --frozen-lockfile --ignore-scripts` とビルドに成功。実ツリーと検証コピーで143件一致。検証コピーには実効workflowが入り、その変更で候補が変わる。欠落時は停止し、既存側CIの変更だけでは候補が変わらない。
3. v2 CIはGitのsparse checkoutで `v2/` と専用workflowだけを取得し、ルートのmanifest・lockfile・依存があれば停止する。既存CIと同じ3つのActionを同一コミットに固定した。読取専用、認証情報の永続化なし、キャッシュ無効、専用の同時実行グループ、成果物の外部配布なし。YAML、設定値、各runのシェル構文、Gitの取得パターンをローカルで確認した。
4. PostgreSQLとPresidioは毎回固有のComposeプロジェクトで起動する。動的なloopbackポート、一時パスワード、tmpfs、専用クラスターマーカーを使用。起動完了後にポートを照合する。別サービスへの差替えを拒否し、無印の実クラスタに対するDDL・seed・接続を拒否した。検証終了後に専用環境を破棄した。

## 初回移設時のローカル検証（[6c7805c](https://github.com/TommyKammy/AccessKit/commit/6c7805cba2f20d3b2a232179801942cde67ec997)）

macOS arm64、Docker 28.4.0、Compose 5.1.1。CIの通常PR相当の条件で実施した。LinuxのGitHub Actions、既存の夜間2万回、リモートでのイメージ取得は検証に含めない。固定digestのローカルイメージを使った。

| 対象 | 実行・結果 |
|---|---|
| 既存 Node 26.13.0 | seed 20261203、2,000回。`pnpm test` は型・生成物・境界を含め759件合格。`test:postgres` は91件合格。両方スキップ0 |
| 既存の配布・回帰 | `package:check` 13件、`bench` 性能・メモリ、`bench:dlp` 予算・期限に合格。両workspaceの `pnpm audit` は既知の該当0件 |
| v2 Node 22.12.0 | seed 20261220、500回。`typecheck` は5パッケージの境界・型に合格。`test:unit` 85件合格、実PG依存1件スキップ。実サービス用スイートは別実行 |
| v2配布物 | `package:check` で5件のtarballを固定導入。Nodeとworkerd 2026-12-03で合格 |
| 起動・再起動 | Pythonのreadiness試験3件合格。`test:startup:matrix` は初回、両方の再起動2回、各サービス単独再起動の全5条件で初回HTTP 200、各20呼出し、完了を確認 |
| v2実サービス | `test:live` 21件合格、スキップ0。PostgreSQL 16.16で固定17・本人150・委任150の計317件を照合。実Presidio、TX・監査、参照ホストを含む |
| v2 Gate | `test:gate` 7件合格、スキップ0。固定58件、生成2,000件（許可57、拒否1,899、DLP障害44）、契約変更の伝播を確認 |

[実行手順](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/README.md#開発と検証)に従い、初回移設候補の実サービス試験はDockerからファイルを読み取れる空の検証コピーで行った。作業途中の別の一時領域では初期化SQLがディレクトリとしてマウントされ、PostgreSQLが起動せず起動試験と結合試験を中止した。この試行は合格数に含めていない。マーカーや起動待ち条件は維持した。

## PR #104の初回CIと修正

[初回v2 CI](https://github.com/TommyKammy/AccessKit/actions/runs/50628124001)では型・単体が合格し、配布物と結合が失敗した。[当時の候補入力](https://github.com/TommyKammy/AccessKit/blob/6c7805cba2f20d3b2a232179801942cde67ec997/docs/measurements/V2-03-inputs.sha256)のSHA-256は `7640a65c86d8cb784e84460f0f6ae61907bbdae614947f2e3f63ff69f14d3770`。初回の合格結果は修正後の候補に加算しない。

- CIの配布物利用側で、公開時期の確認に必要なメタデータが不足し `ERR_PNPM_NO_OFFLINE_META` で停止した。空のキャッシュで再現。CIでは `pnpm run package:check --prefer-offline` を指定し、公式レジストリから不足分を取得する。既定はオフラインのまま。どちらも14日待機、固定lockfile、スクリプト禁止を維持し、導入後にlockfileの内容も照合する。空キャッシュで121件のポリシー検査、Nodeとworkerdが合格した。
- 結合試験では新規起動と両サービスの再起動2回で初回200、DLP区間は順に297.4、293.1、274.7 ms。Analyzer単独再起動時に子プロセスが失敗し、以降の検証を中止した。当時のログだけではHTTPステータスと原因は確定できない。共有環境でのスレッド競合を抑えるため、Analyzerの数値演算ライブラリのスレッド数を1に制限した。失敗時に数値だけで応答・所要時間・呼出数を記録する。各サービス1ワーカー、実データを含まない準備確認、初回1回、実DLP20件、300 msの期限と受入条件を維持する。

## PR #104の独立レビュー対応（2026-12-21 JST）

[レビュー対象](https://github.com/TommyKammy/AccessKit/commit/25b2bb6b4a1fd4c13b3bc555fb597d0d74bb4a39)の入力一覧のSHA-256は `e5b4c34a010453cc9f932cb86d5cba7b9dc177b42e2af3102e1e43b683d8c1d0`。[e7eea13](https://github.com/TommyKammy/AccessKit/commit/e7eea131da9e570d66df8b601c39b1507e91ea7c)までに、一覧のうち8ファイルを更新した。依存宣言、両workspaceと利用側のlockfile、既存側の製品コード、CIに差分はない。

- R-01・R-03　詳細と一覧はスキーマ索引と同じパスでオブジェクト・配列をたどる。配列要素のマスク、除外、DLP、重複排除を確認した。DLPの結果が揃うまで保護済み出力を作らず、障害時は503で拒否する。
- R-02　TypeBoxのUnionはスカラーの選択肢だけを許可する。オブジェクトや配列を含むUnionは起動時に拒否する。既存のnullable文字列とリテラルのUnionは受け入れる。
- R-04　Week 6の利用側検査はCIと同じ `package:check --prefer-offline` を使う。単独の `package:check` は既定のオフライン動作を維持する。依存の待機期間、固定版の検査、スクリプト禁止は変更しない。

最初の回帰試験15件は修正前に14件が失敗し、スカラーUnionの対照試験だけが合格した。[最初の修正](https://github.com/TommyKammy/AccessKit/commit/afef7686fefd34ff8975b3bd941fcc75508e20f9)後に単体100件が合格した。その後のレビューで次の2件を追加し、どちらも修正前の失敗を確認した。

- [複合型の起動時検証](https://github.com/TommyKammy/AccessKit/pull/104#discussion_r4995385331)　`Type.Intersect` や動的キーのRecordなど、子項目を列挙できない構造を単一リーフとして登録しない。
- [親に分類のない配列とオブジェクト](https://github.com/TommyKammy/AccessKit/pull/104#discussion_r4995385334)　資源全体の読取許可では契約に宣言されたトップレベル項目を使う。個別の項目制限、委任時の積集合、拒否を維持する。

[単体102件合格時点](https://github.com/TommyKammy/AccessKit/commit/88f4f48834356d8a149069c2d965ec5e967c3b1a)の追加指摘から、投影処理に関係する次の2件に対応した。追加した4試験はいずれも修正前に失敗した。

- [子項目の拒否](https://github.com/TommyKammy/AccessKit/pull/104#discussion_r4995448270)　契約の `nestedPaths` に配列要素と中間のオブジェクトを含める。CASLの本人・委任先のどちらかで拒否されたパスを `deniedPaths` に集め、詳細・一覧のDLPや出力の前に除外する。
- [スカラーの実行時検査](https://github.com/TommyKammy/AccessKit/pull/104#discussion_r4995448273)　オブジェクトや配列など、型・リテラルが一致しない値は出力せず、除外した項目のパスを記録する。nullableとリテラルのUnionも検査する。

修正後は境界・型、単体106件、Node・workerdの配布物検査が合格した。単体でスキップする実PG試験1件は結合で扱う。Week 6の単体合格数の下限を85件から106件に更新した。

同じ候補の使い捨て環境でPostgreSQL 16.16と実Presidioを検証した。readiness試験3件、起動・再起動5条件（全て初回200、各20件一致）、結合21件、Gate 7件が合格した。結合とGateはスキップ0。行集合317件、固定58件、生成2,000件を照合し、専用環境を破棄した。

R-04は空のpnpmメタデータキャッシュと既存のパッケージストアで確認した。DB・Presidioを接続せずに `pnpm run gate:week6` を実行し、固定導入、型、単体、配布物利用側、伝播試験の5段階が合格した。この部分検証の終了値は2（INCOMPLETE）。正式な性能比較、実ホスト観測、修正後の独立レビューを含む総合判定は行っていない。

## PR #104の追加指摘4件（2026-12-21 JST）

`e7eea13` の候補入力SHA-256は `d6b47c45811abdac89457f3011cc942ef1dedbcf21819299ba85d0d2a4404fb6`。カーソルの時刻精度を含めて、候補入力143件のうち16ファイルを更新した。既存製品側、両CI、依存宣言、lockfileは変更していない。

| 指摘 | 変更と確認 |
|---|---|
| [P1 親項目の更新](https://github.com/TommyKammy/AccessKit/pull/104#discussion_r4995482753) | 置換で消える可能性がある省略項目を含め、本人・委任先の子項目の更新拒否を検査する。拒否時は `applyPatch` 0回、バージョン不変、拒否監査のみコミット。許可時の更新も確認した。 |
| [P2 子項目の読取](https://github.com/TommyKammy/AccessKit/pull/104#discussion_r4995482756) | 本人と委任先の許可範囲をパス単位で交差させる。詳細・一覧とも、許可された子に到達するための親をたどり、同階層の他の項目を出力やDLPの対象から除く。 |
| [P2 SQL予約語](https://github.com/TommyKammy/AccessKit/pull/104#discussion_r4995448275) | 検査済みのテナント列・条件列・テーブル別名を引用する。PostgreSQL 16.16で `group` と `order` を列名に使い、別名なしと別名 `select` の2通りで行集合を検証した。従来の317件とは別に実施した。 |
| [P2 カーソル](https://github.com/TommyKammy/AccessKit/pull/104#discussion_r4995482762) | HTTPとMCPでサーバーが発行する形式を共通検査する。各経路で不正な5種類を `VALIDATION_FAILED` とし、DLP呼出しと業務監査が0件であること、有効な形式では取得できることを確認した。 |

修正前には追加単体8件のうち7件が失敗し、更新許可の対照試験だけが合格した。実PGでは予約語で構文エラー、MCPでは不正なカーソルで先頭ページが返った。

[カーソルの時刻精度に関する追加指摘](https://github.com/TommyKammy/AccessKit/pull/104#discussion_r4995568280)も同じ検証に含めた。`5f8a580`（入力SHA-256 `883715dcab1550ee05f6ab6bb990d2ffade773477803f99543d25414e178e943`）では、同時刻の11件と1マイクロ秒前の1件を10件ずつ取得すると、時刻の切捨てで2件が抜けた。新しいカーソルはPostgreSQLの時刻を6桁の小数秒で引き継ぎ、従来の3桁形式も受け付ける。HTTPとMCPでそれぞれ2ページを結合し、12件のIDと順序がDBの並びと一致した。

v2参照実装だけを変更した中間候補では、CASL基準側が3桁でカーソルを出力し、D10・D11の応答比較に失敗した。v2内のCASL基準実装と合成参照ホストにも同じ時刻精度を適用した。中間候補の型検査で見つかった参照ホストの詳細取得の代入漏れも修正した。比較の期待値と条件は維持し、中間候補の結果を最終候補に合算していない。

修正後の同一候補で型・境界、単体114件、配布物（Node・workerd）、readiness 3件、起動・再起動5条件（初回HTTP 200、各20件一致）、結合23件、Gate 7件（固定58件・生成2,000件）が合格した。単体で省いた実PG試験1件は結合で実行し、結合とGateのスキップは0件。Week 6の単体下限は114件、D07の下限は6件に更新した。空のメタデータキャッシュでのWeek 6部分実行は固定導入・型・単体・配布物・伝播の5段階が合格、総合はINCOMPLETE（終了値2）。

## PR #104のR-05〜R-07（2026-12-21 JST）

[913b639](https://github.com/TommyKammy/AccessKit/commit/913b63943ea2d246eefb8b309b14a38107807fc8) の入力一覧のSHA-256は `c3778a86dd327a51ea66da90feede4bf610ea4ec8449b2531c5129e7ef9b43ee`。今回の変更は候補入力143件のうち10ファイル。既存側の製品コード、両CI、依存宣言、lockfileは変更していない。

| 指摘 | 決定と回帰試験 |
|---|---|
| R-05 親子の書込可否 | PATCHは最上位キーの一括置換。子の `writable` 未指定は読み取り専用とし、親と子の書込可否が矛盾する契約は定義時に拒否する。省略可能な子、配列の要素、親だけが読み取り専用の場合も検査した。書込索引とPATCHスキーマは同じ最上位キーを使い、配列内オブジェクトの未宣言キーも拒否する。更新可能な試験契約はリーフにも明示し、CASLによる拒否と監査の検査を維持した。 |
| R-06 投影対象外の値 | 詳細・一覧ともに許可、親の通過、除外を値の参照前に判定する。除外対象のgetter呼出しは0回。許可項目の出力と除外パスの記録を確認した。 |
| R-07 Ticket一覧の比較 | HTTPの件数はv2の既定20件・上限50件を採用。CASL基準側でカーソル形式・日時・UUIDを検証する。実PGで両案とも不正カーソル6種類を400で拒否し、業務監査0件。件数指定8条件と11件ずつ全ページのID・順序を照合した。 |

修正前は追加単体6件とD10の新しい比較試験が失敗した。修正後は同じ候補を空の作業場所に展開し、Node 22.12.0、pnpm 12.23.0、seed 20261220、500回で型・境界、単体120件、Node・workerdの配布物検査に合格した。単体の実PG依存1件は結合で実行した。

使い捨てのPostgreSQL 16.16と実Presidioでreadiness 3件、起動・再起動5条件（初回200、各20件一致）、結合24件、Gate 7件が合格した。結合とGateはスキップ0。行集合317件、固定58件、生成2,000件を照合した。Week 6の合格数の下限を単体120件、D10は2件に更新した。空のメタデータキャッシュでの部分検証は固定導入・型・単体・配布物・伝播の5段階に合格し、総合はINCOMPLETE（終了値2）。

## Presidio起動直後の503再発（2026-12-21 JST）

[54f7f3fの結合ジョブ](https://github.com/TommyKammy/AccessKit/actions/runs/50698181137/job/156440717120) は新規起動時の初回一覧でHTTP 503となった。全体346 ms、DLP区間303 ms、呼出しはDLP 20件、Analyzer 20件、Anonymizer 19件。残る4条件とCIの結合・Gate試験は未実施。候補入力は `0c5846d3b1e01984ed272ad5427ac0c766c398e0d5b09f20941b81515fe82c1b`。この失敗はローカルの合格や後続候補で置き換えない。

固定イメージのAnalyzerをネットワークから隔離し、合成文を使って初回処理時のPythonモジュール読込みを確認した。従来のメール単独の準備確認では電話番号の地域データが読み込まれず、後続の電話番号を含む文で初めて読み込まれた。新しい準備確認の合成文では地域データ29モジュールが読み込まれ、続けて試した電話番号を含む別の文での追加読込みは0件だった。これは初期化が業務要求に残る経路の確認であり、当時のCIの遅延原因を特定したものではない。

[準備確認](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/scripts/presidio_readiness.py)は、メール・電話の両方の検出位置と、別に指定した2範囲の匿名化結果をサービスごとに検査する。[D03の手順](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/plan/d03-measurement-protocol.md)に従い、各1ワーカー、各5秒ごとのGETとPOST、実要求は初回1回、DLP期限300 msを維持した。業務処理、依存、イメージ、CI設定は変更していない。候補入力143件の変更は準備確認とその回帰試験の2件。

| ローカルの起動条件 | 初回HTTP | DLP区間（ms） | 変換一致件数 |
|---|---|---:|---:|
| 新規 | 200 | 122.5 | 20 |
| 両サービス再起動1回目 | 200 | 117.7 | 20 |
| 両サービス再起動2回目 | 200 | 127.9 | 20 |
| Analyzerのみ再起動 | 200 | 128.7 | 20 |
| Anonymizerのみ再起動 | 200 | 97.6 | 20 |

同じ候補を空の作業場所に展開し、Node 22.12.0、pnpm 12.23.0、seed 20261220、500回で検証した。準備確認の回帰試験は変更前に2件が失敗し、変更後に5件すべて合格。型・境界、単体120件、Node・workerdの配布物検査に合格した。実PG依存1件は単体で省き、結合で実施。起動試験とは別の使い捨て環境で結合24件、Gate 7件に合格し、スキップは0件。PG行集合317件、固定58件、生成2,000件を照合した。Week 6は固定導入・型・単体・配布物・伝播の部分実行で5段階合格、総合はINCOMPLETE（終了値2）。正式計測は再実施していない。

## PR #104のR-08・R-09（2026-12-21 JST）

[8669cb0](https://github.com/TommyKammy/AccessKit/commit/8669cb0df516dfe672b3442260ab3d2fdf869d01) の入力一覧のSHA-256は `edc32b09aa2d1b53e3e09077cbe85f83df542d0913b1e12775891acf13736706`。この候補の[起動試験](https://github.com/TommyKammy/AccessKit/actions/runs/50702260076/job/156453624519) は5条件とも初回HTTP 200だった。独立レビューで以下の2点を確認した。修正は候補入力143件のうち8ファイル。既存製品、両CI、依存、lockfile、Presidioの準備確認は変更していない。

- R-08（`35ec14a`）　CASL基準とv2のTicket一覧は、年0000と符号付き拡張年をカーソルの復号時に拒否する。修正前に実PGで年0000に対するCASL基準の503とMCPの内部エラーを再現した。修正後は小数秒3桁・6桁の年0000、負の年、5桁の年、存在しないうるう日を追加検証し、両案のHTTPで400、MCPで `VALIDATION_FAILED` を確認した。不正入力の業務監査は0件。HTTPで0001年と9999年、MCPで0001年を受理し、マイクロ秒とUUIDによるページ継続の検査にも合格した。
- R-09（`9f6172b`）　`patchRequiredFields` と書込可能な最上位キーの重複を契約定義時に拒否する。修正前は版番号とその他の必須項目で重複検査2件が失敗した。修正後は両方を拒否し、正常な契約では公開スキーマと入力検査の両方で版番号の必須指定と最小値1を維持した。単体試験を3件追加し、Week 6の合格数の下限を123件に更新した。

同じ候補を空の環境に展開し、Node 22.12.0、pnpm 12.23.0、seed 20261220、500回で型・境界、単体123件、Node・workerdの配布物検査に合格した。単体で省く実PG依存1件は結合で実施。準備確認5件、起動・再起動5条件（初回HTTP 200、DLP区間102.0〜134.5 ms、各20件一致）に合格した。別の使い捨て環境でPostgreSQL 16.16と実Presidioによる結合24件、Gate 7件がスキップなしで合格した。PG行集合317件、固定58件、生成2,000件を照合した。Week 6部分実行は固定導入・型・単体・配布物・伝播が合格し、総合はINCOMPLETE（終了値2）。正式な性能計測は再実施していない。

## 受入の境界と次の作業

[ADR-002](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/adr/ADR-002-pause-performance-tuning.md)の保留を継続する。移設前の特権HTTP詳細のp95増分 +5.702667 msはG3上限を超え、当時の判定はNO-GO。今回の修正後の正式性能比較・Week 6総合判定は未実施。実ホスト観測は対象と期間の指定待ち。日本語・混在文の氏名検出も未解決である。

ADR-061の段階2で行った合成データの比較、既存応答・更新・監査への影響、比較停止の検証は[V2-04](V2-04-reference-comparison.md)に記録した。今回のv2内の参照試験はこの比較に算入しない。実ホスト接続、二重強制、切替、公開は個別に判断する。
