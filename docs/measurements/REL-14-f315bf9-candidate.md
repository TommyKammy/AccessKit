# REL-14　PR #110 統合後の正式リリース候補

2026-12-22 JST。[PR #110](https://github.com/TommyKammy/AccessKit/pull/110) をマージしたmainを AccessKit 0.1.0 Developer Preview の正式候補に固定した。[公開判定](REL-14-decision.md)はNO-GOを維持する。候補固定・検証用コードと記録はOpenAI Codex（GPT-6）が担当。今回の製品全体の独立レビューは未実施。

| 対象 | 固定値 |
|---|---|
| 製品 | [f315bf90c02e9fa1f1e99c172379f5e7e466b26f](https://github.com/TommyKammy/AccessKit/commit/f315bf90c02e9fa1f1e99c172379f5e7e466b26f) |
| Git tree | `d45193f67e94ba31685472a7f04a872f35fcba39`。PR先頭 `699123a` と一致 |
| 製品lockのSHA-256 | `8f204a84995fd16e7f9aaca9df145a8256bea5908ac01673bc1ed953ad6ff896`。[固定入力13件](REL-14-f315bf9-inputs.sha256)は前候補と一致 |
| 検証用commit | `01ced957472e07a71d675008754bc460a90b16e8`。[確認手順](../plan/rel-14-f315bf9/README.md)でこの版から製品を別checkoutに取り出す |
| [専用run 51027282039](https://github.com/TommyKammy/AccessKit/actions/runs/51027282039) | [正式HTTP測定](REL-14-f315bf9-linux.md)は一覧2件の上限超過により **NO-GO**。欠測0件。障害・復旧と再導入は成功 |
| mainの通常CI | [run 51026136589](https://github.com/TommyKammy/AccessKit/actions/runs/51026136589) は6区分と集約の全7ジョブ成功。正式HTTP測定は含まない |

[前候補 06e553f](REL-14-candidate.md) から [R-17・R-40](REL-14-r17-r40.md) と [P2・P3の25件](REL-14-p2-p3.md) を是正した。製品・参照ホストのsrcの差分は15ファイル。製品差分の最終コミット `daf011c` からこの候補までは文書と履歴照合の変更のみ。検証用コミットは旧版の照合先を維持し、専用の確認先を追加した。測定条件・判定器・製品に変更はない。

## 同一候補での回帰

macOS arm64、Node 26.13.0、pnpm 12.23.0、PostgreSQL 17.12 UTF8、実Presidio。製品は用途別の新規クローンで `pnpm install --offline --frozen-lockfile --ignore-scripts` を実行した。各系列の前後にcommit・tree・入力・作業差分を照合した。

| AK_SEED | AK_RUNS | 通常 | 実PG | Gate | 生成HTTP | 許可 | 拒否 | エラー | 更新確定 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 20261203 | 2,000 | 970 | 209 | 4 | 2,000 | 960 | 972 | 68 | 52 |
| 20261220 | 500 | 970 | 209 | 4 | 2,000 | 909 | 1,025 | 66 | 67 |

- `pnpm run test` と `pnpm run test:postgres` は両seedで失敗・取消・省略0件。Gateは後者に含み、各2,000件はその内数。拒否・エラーも期待値との一致を確認した。検証用コミットの通常試験970件も別クローンで成功した。
- `pnpm run test:presidio` の新規起動、両サービス再起動2回、Analyzer単独、Anonymizer単独で初回一覧は順に145、122、116、129、121 ms。全条件で一覧・詳細200、監査各2件、Analyzer各31回・Anonymizer各20回。Projectの検出と障害時取消も成功。過去の初回期限超過の原因は未特定。
- `pnpm run test:ticket` は詳細・一覧・更新・障害時取消・復旧・受領証再送・配送を確認。[事前試験](../plan/rel-11/preflight.mjs) は同等性確認でAnalyzer 102回・Anonymizer 0回。CASL基準・統合版ともcursorを101件発行して100件保持し、監査101件を確認した。
- `pnpm run bench` と `pnpm run bench:dlp` は既定設定で各3回、失敗0件。部品予算の合格と正式HTTP測定は別に扱う。`pnpm run eval:dlp` が成功。`node docs/plan/v2-22/check.mjs`、`node docs/history/check.mjs`、凍結資料のMANIFEST全29件を照合した。夜間設定と全変異試験は実施していない。
- `pnpm audit --json` は照会時点で92件、全重大度0件。`pnpm run sbom:workspace` は59コンポーネントと依存グラフが[REL-02](REL-02-workspace.cdx.json)と一致。公開スコープの権限や名前の空きを証明する検査ではない。

## 配布物の固定と再導入

[REL-07](../plan/rel-07/publication.md) の順で `pnpm run package:check -- --offline` を通常・候補（`--candidate`）それぞれ標準・PG付き（`--ticket-postgres`）で実行し、4構成とも合格。`node scripts/check-distribution.mjs` で各組の実tarball、利用側lock、型、Node、Web、QuickstartとPGでのTicket・Projectの検証結果を照合した。

- [候補の梱包ハッシュ](REL-14-f315bf9-archives.md)と[配布用SBOM](REL-14-f315bf9-distribution.cdx.json)は製品13件・外部19件。前候補から enforcement、gateway、identity-jose、plan-kysely の4梱包が変化した。依存グラフとNOTICEは一致。
- 別クローンで保存原本から[空の利用環境に再導入](REL-14-f315bf9-peers.json)した。標準とPG付きは各13製品176ファイル、Gateway単体は2製品40ファイル。導入前後に両組の実ファイルを照合した。
- 前候補と今回の入力取り違えを双方向で拒否。前候補の保存物と、コピー上のNOTICE、SBOM、照合結果、入力一覧、Gateway梱包を1件ずつ変更した5条件も拒否した。保存原本35ファイルはリポジトリ外で書込みを制限し、ハッシュと実ファイルを再照合した。公開の承認は未取得。
