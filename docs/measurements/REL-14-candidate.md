# REL-14　次の正式候補の固定と回帰

2026-12-22 JST。[PR #109](https://github.com/TommyKammy/AccessKit/pull/109) 統合後のmainを AccessKit 0.1.0 Developer Preview の検証対象とした。[旧候補のNO-GO](REL-13-candidate.md)と[公開停止](REL-14-decision.md)を維持する。以下は固定時点の検証記録。正式測定と独立レビューの結果は後続の証跡で区別する。

| 識別対象 | 固定値 |
|---|---|
| 製品commit | [06e553f7e0f96eb49018010b7ecbeafddb1f7589](https://github.com/TommyKammy/AccessKit/commit/06e553f7e0f96eb49018010b7ecbeafddb1f7589) |
| tree | `1978ff2a4e8bf0d97ed1d8557916526d22b6492e` |
| 製品lockのSHA-256 | `8f204a84995fd16e7f9aaca9df145a8256bea5908ac01673bc1ed953ad6ff896`。[固定入力13件](REL-14-inputs.sha256)のうち旧候補との差は通常CI定義のみ |
| 検証用commit | [514bf0ec302de6f036a7f89bdb6b9c9bced90ef9](https://github.com/TommyKammy/AccessKit/commit/514bf0ec302de6f036a7f89bdb6b9c9bced90ef9)。[専用run 51007497705](https://github.com/TommyKammy/AccessKit/actions/runs/51007497705)。測定・障害試験・再導入を別々のLinux x64 runnerで直列実行する構成 |
| 通常CI | [mainのrun 51003000365](https://github.com/TommyKammy/AccessKit/actions/runs/51003000365) は同一commitで7ジョブ成功。正式なHTTP測定は含まない |

`23a07c3..06e553f` では製品ソース3件と参照ホストのソース5件が変化した。詳細監査、一覧、更新、Projectの設定、必須検査、終了処理の変更と回帰は[修正履歴](../plan/rel-13/README.md)を参照。検証用の変更は製品の外に置き、過去の照合先を維持して `--rel-14` を追加した。判定器、比較順、試行数、期限と閾値は変更していない。

## ローカルでの検証

macOS arm64、Node 26.13.0、pnpm 12.23.0。系列ごとにクリーンなクローンで [verify.sh](../plan/rel-14/verify.sh) の `--inputs` を前後に実行し、`pnpm install --offline --frozen-lockfile --ignore-scripts` と `pnpm run build` を使用した。[開発ガイド](../README.md)に沿い、使い捨てPG 17.12と固定版の実Presidioを合成データで検証した。

| AK_SEED | AK_RUNS | pnpm run test | pnpm run test:postgres | Gate | 生成HTTP | 許可 | 拒否 | エラー | 更新確定 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 20261203 | 2,000 | 955 | 203 | 4 | 2,000 | 960 | 972 | 68 | 52 |
| 20261220 | 500 | 955 | 203 | 4 | 2,000 | 909 | 1,025 | 66 | 67 |

各行の `AK_SEED` と `AK_RUNS` を環境変数に設定して `pnpm run test` と `pnpm run test:postgres` を実行した。後者はGateも含む。追加seedの500回は[通常CIの移植確認設定](../../.github/workflows/ci.yml#L76)に合わせた。[生成HTTP](../../test/gate/ticket.pg.mjs#L131)は両seedとも `Math.max(2000, RUNS)` が適用され、実行ログの合計もそれぞれ2,000件だった。

- 両seedとも失敗・取消・省略は0件。生成HTTPの拒否・エラーは期待値と一致した応答。別クローンでも凍結導入後の `pnpm test` が955件合格した。実行はOpenAI Codex（GPT-6）が担当し、独立担当の実行件数には含めない。
- `pnpm run test:presidio` は新規起動、両サービス再起動2回、Analyzer単独、Anonymizer単独の順に初回ページ151、123、110、127、118 ms。初回一覧・詳細は各200、監査各2件、Analyzer各31回、Anonymizer各20回。[過去の初回期限超過](REL-13-list-finish.md)は今回再現せず、原因は未特定。英語の検出と非検出各3件、応答異常・期限・停止各2件、Projectのマスクと更新取消を確認した。
- `pnpm run test:ticket` は詳細・一覧・更新、停止時取消、再起動後の受領証再送と配送が合格。[事前試験](../plan/rel-11/preflight.mjs)は同等性確認でAnalyzer 102回、Anonymizer 0回。A・Dとも101件発行、直近100件保持を確認した。
- `pnpm run bench` と `pnpm run bench:dlp` の既定設定は各3回、基本1,000サンプル。7・30シナリオの失敗各0件。追加の性能追求、夜間設定、全変異試験は実施していない。
- 保証照合表、旧資料の参照、凍結資料29件が一致した。`pnpm audit --json` は照会時点で92件、全重大度0件。`pnpm run sbom:workspace` の59コンポーネントと依存グラフは[REL-02](REL-02-workspace.cdx.json)と一致した。

## 配布物の照合

[REL-07](../plan/rel-07/publication.md)に沿って `pnpm run package:check -- --offline` で通常版・候補版それぞれ標準・PG付きの4構成が合格した。`node scripts/check-distribution.mjs` で各組を照合。実tarballの型・Node・Web・Quickstartと、PG付きでTicket・ProjectのHTTPと監査配送を確認した。

- [固定ハッシュ](REL-14-archives.md)と[配布用SBOM](REL-14-distribution.cdx.json)は製品13件、外部19件。旧候補から enforcement、gateway、protector-json のハッシュと利用側の実行時lockが変化した。外部依存、依存グラフとNOTICEは不変。
- [保存物の再導入](REL-14-peers.json)は標準・PG付き各13製品176ファイル、Gateway単体2製品40ファイル。空の3構成で実ファイルとpeerを照合した。
- 旧候補との入力取り違えを双方向で拒否した。旧保存物、別コピーのNOTICE・SBOM・梱包一覧・入力一覧・Gateway梱包を1件ずつ変えた5条件も拒否した。候補の保存原本は再照合に成功し、他候補と分けてリポジトリ外に保管した。POの承認対象には指定していない。

## 後続の独立試験と証跡

PO指定のAntigravity CLI 1.6.1（Gemini系列）で、取りまとめ側が `gemini-4-neon-xhigh` を選択した。文書と検証用コードの担当はOpenAI Codex（GPT-6）。実装会話を引き継がない試験専用の新規プロジェクトで、独立担当が[DOC-16 §4.1](DOC-16-independent-review-plan.md)の凍結導入と通常試験を実施した。読取り専用の各セッションとは区別する。

- 最初のクローンでは、CLI内からオフライン用のキャッシュを参照できず導入が止まった。試験は未実施。別途、固定候補のlockと公式npmから `--frozen-lockfile --ignore-scripts` で専用ストアを作成した。
- 別の新規クローンで独立担当が `git rev-parse HEAD` と作業差分を確認した。専用ストアを指定した `pnpm install --offline --frozen-lockfile --ignore-scripts` はダウンロード0件、終了0。初回の `AK_SEED=20261203 AK_RUNS=2000 pnpm test` は境界検査で子プロセス起動の `EPERM` により試験本体の開始前に停止した。同じCLIセッションで同一コマンドを再実行し、終了0、955件合格、失敗・取消・省略は各0件。実行前後の `git status --porcelain` は空。取りまとめ側が実行記録と候補の入力一致を照合した。独立担当によるDocker・実PG・欠陥注入は対象外。
- [正式測定とLinuxの検証結果](REL-14-linux.md)と[リリースノート](../release-notes/0.1.0-06e553f.md)は固定後の文書。旧ノートは[当時の候補](../release-notes/0.1.0-23a07c3.md)に対応する。
