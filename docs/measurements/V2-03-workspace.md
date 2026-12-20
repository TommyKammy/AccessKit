# V2-03 | v2の独立workspaceとCI分離

2026-12-20 JST。対象は[ADR-061](../adr/ADR-061-staged-v2-integration.md)の段階1。**同居に必要なローカル検証に合格した。** [PR #104](https://github.com/TommyKammy/AccessKit/pull/104)の初回CIでv2の2ジョブが失敗した。修正後の実行結果は同PRの最新コミットで確認する。統合コミットの確定と同居の最終受入は未実施。既存製品のAPI・配布対象・既定経路、[INV-01〜19](../plan/v0.1/docs/12_Security_Invariants.md)は変更していない。

## 入力と出所

取込み時のGitHub `main`、ローカル `origin/main` と作業ブランチのHEADは [ab926d798ab0892f7f16d496b88c6391dfbd9f20](https://github.com/TommyKammy/AccessKit/commit/ab926d798ab0892f7f16d496b88c6391dfbd9f20) で一致した。ADR-061の比較基点から追加差分なし。以下は初回CIを受けた修正後の内容ハッシュ。統合時にコミット、両lockfile、実効CI、検証対象を再照合する。

| SHA-256の対象 | 値 |
|---|---|
| [V2-02の移設元](V2-02-dependencies.md) | `947e1de37c1145ad74fa8923ac9e82bd835f2bffd5a2c5102cc5cac8260128a8` |
| [V2-03の候補入力143件](V2-03-inputs.sha256) | `e5b4c34a010453cc9f932cb86d5cba7b9dc177b42e2af3102e1e43b683d8c1d0` |
| [既存lockfile](../../pnpm-lock.yaml) | `30291262f32ed97d012c2c843c22a01fb862a250cf05cbacf4ed9bef621e224a` |
| [v2 lockfile](../../v2/pnpm-lock.yaml) | `5c8d9b779c58109d21d112cfdeb68fd72d4d9418c4b9cd27cc0fdd2b4d6485ad` |
| [既存CI](../../.github/workflows/ci.yml) | `c83768c7cf06713f8c049045c0b5fd81dbf380005ea1c740d6273930beb10b02` |
| [v2専用CI](../../.github/workflows/accesskit-v2.yml) | `d93573e7cc2c3d9c6944baa897699b8fe4522bf507739b9113bb5a4b82cdf00a` |

[選別一覧](V2-02-files.csv)の全153件を移設前後に元ファイルのSHA-256で照合した。今後は[このリポジトリのv2](../../v2/README.md)を正本とする。元の候補と原票は出所照合用に保管する。

- 維持予定130件のうち初回移設時は128件が同一。CI修正で配布物試験と起動診断の4件も変更した。`.gitignore` は生の結果を除外し、Presidioの実試験は実行時だけ接続先を解決するよう変更した。
- 調整対象10件に環境分離と候補識別を反映した。CI 1件を移設した。文書12件のうち10件は公開用に編集し、`CLAUDE.md` とD10の比較範囲はそのまま使った。旧測定原票、依存ディレクトリ、生成物、端末設定は持ち込んでいない。
- [使い捨て環境のランナー](../../v2/scripts/with-fixtures.ts)と[検証コピーの試験](../../v2/test/scripts/candidate.test.ts)を新設した。計155件のうち文書12件を除く143件が識別対象。リポジトリ直下で `shasum -a 256 -c docs/measurements/V2-03-inputs.sha256` を実行し、一覧自体のSHA-256も上表と照合できる。
- 依存差分なし。V2-02の[審査表](V2-02-dependencies.csv)と[SBOM](V2-02-candidate.cdx.json)を維持した。両側ともpnpm 12.23.0、公開後14日の待機、依存スクリプト禁止を継続する。

## 分離の確認

1. `pnpm -r list --depth -1 --json` で、既存はルートと13パッケージ・参照例1件、v2は専用ルートと5パッケージ・参照例2件。共通のパッケージ名は0件。既存の製品・参照例・スクリプト・CI・設定・lockfileにGit差分なし。凍結パックのMANIFESTは29件一致、`poc/g0/` も不変。
2. 既存のみを基点から展開した空環境と、[候補識別処理](../../v2/scripts/candidate.ts)で取り出したv2のみの空環境で、それぞれ `pnpm install --offline --frozen-lockfile --ignore-scripts` とビルドに成功。実ツリーと検証コピーで143件一致。検証コピーには実効workflowが入り、その変更で候補が変わる。欠落時は停止し、既存側CIの変更だけでは候補が変わらない。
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

[実行手順](../../v2/README.md#開発と検証)に従い、初回移設候補の実サービス試験はDockerからファイルを読み取れる空の検証コピーで行った。作業途中の別の一時領域では初期化SQLがディレクトリとしてマウントされ、PostgreSQLが起動せず起動試験と結合試験を中止した。この試行は合格数に含めていない。マーカーや起動待ち条件は維持した。

## PR #104の初回CIと修正

[初回v2 CI](https://github.com/TommyKammy/AccessKit/actions/runs/50628124001)では型・単体が合格し、配布物と結合が失敗した。[当時の候補入力](https://github.com/TommyKammy/AccessKit/blob/6c7805cba2f20d3b2a232179801942cde67ec997/docs/measurements/V2-03-inputs.sha256)のSHA-256は `7640a65c86d8cb784e84460f0f6ae61907bbdae614947f2e3f63ff69f14d3770`。初回の合格結果は修正後の候補に加算しない。

- CIの配布物利用側で、公開時期の確認に必要なメタデータが不足し `ERR_PNPM_NO_OFFLINE_META` で停止した。空のキャッシュで再現。CIでは `pnpm run package:check --prefer-offline` を指定し、公式レジストリから不足分を取得する。既定はオフラインのまま。どちらも14日待機、固定lockfile、スクリプト禁止を維持し、導入後にlockfileの内容も照合する。空キャッシュで121件のポリシー検査、Nodeとworkerdが合格した。
- 結合試験では新規起動と両サービスの再起動2回で初回200、DLP区間は順に297.4、293.1、274.7 ms。Analyzer単独再起動時に子プロセスが失敗し、以降の検証を中止した。当時のログだけではHTTPステータスと原因は確定できない。共有環境でのスレッド競合を抑えるため、Analyzerの数値演算ライブラリのスレッド数を1に制限した。失敗時に数値だけで応答・所要時間・呼出数を記録する。各サービス1ワーカー、実データを含まない準備確認、初回1回、実DLP20件、300 msの期限と受入条件を維持する。

## 受入の境界と次の作業

[ADR-002](../../v2/docs/adr/ADR-002-pause-performance-tuning.md)の保留を継続する。移設前の特権HTTP詳細のp95増分 +5.702667 msはG3上限を超え、当時の判定はNO-GO。移設後の正式比較・Week 6総合判定・独立レビューは未実施。実ホスト観測は対象と期間の指定待ち。日本語・混在文の氏名検出も未解決である。

リモートCIの実行と同居の受入後、次の差分でADR-061の段階2に進む。合成データで既存製品の判定、行、項目をv2と比較し、既存応答・更新・監査への影響と比較停止を検証する。今回のv2内の参照試験はこの比較に算入しない。実ホスト接続、二重強制、切替、公開は個別に判断する。
