# REL-14　PR #111 統合後の正式リリース候補

2026-12-22 JST。[PR #111](https://github.com/TommyKammy/AccessKit/pull/111) 統合後のmainを AccessKit 0.1.0 Developer Preview の正式候補に固定した。[ADR-072](../adr/ADR-072-preview-http-performance.md)採択後の最初の候補。候補の固定、機械検証、記録はOpenAI Codex（GPT-6）が担当した。製品全体の独立レビューは未実施。

| 対象 | 固定値と照合先 |
|---|---|
| 製品 | [e323125ea96ce5357bcfbe2495f12d63d663023a](https://github.com/TommyKammy/AccessKit/commit/e323125ea96ce5357bcfbe2495f12d63d663023a) |
| Git tree | `4fdce9d093fa700f021f799f42ef0205770c7e9a`。PR先端 `f684210` と一致 |
| ルートlockのSHA-256 | `8f204a84995fd16e7f9aaca9df145a8256bea5908ac01673bc1ed953ad6ff896`。[入力13件](REL-14-e323125/inputs.sha256)は前候補と一致 |
| [規約と候補](REL-14-e323125/candidate.txt) | `ADR-072-HTTP-1`。[検証用commit `eb8ecd5`](https://github.com/TommyKammy/AccessKit/commit/eb8ecd57ef7d0631939e0fd4ff37a7cc7b42ed36) は製品を唯一の親とし、[手順](../plan/rel-14-adr-072/README.md)で指定した記録5件だけを追加 |

統合後の[通常CI 51037024779](https://github.com/TommyKammy/AccessKit/actions/runs/51037024779)は通常、実PG、サービス、配布、部品予算、依存監査、集約の全7ジョブ成功。正式HTTP比較はこのCIに含まれない。

証跡用の[5ファイル](REL-14-e323125/)は検証用commitの記録を複製した。再生時には検証用commitと製品を別々にcheckoutする。前候補 [f315bf9](REL-14-f315bf9-candidate.md) との比較で製品、参照ホスト、lockの変更はない。検証手順と判定器を変更したため、旧規約の原票を新規約の判定に使用しない。前候補のNO-GOを維持する。

## 回帰試験

macOS arm64、Node 26.13.0、pnpm 12.23.0、使い捨てPostgreSQL 17.12 UTF8。用途別の新規クローンで `pnpm install --offline --frozen-lockfile --ignore-scripts` を実行し、試験前後に候補のcommit・tree・入力・作業差分を照合した。

| AK_SEED | AK_RUNS | 通常 | 実PG | Gate | 生成HTTP | 許可 | 拒否 | エラー | 更新確定 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 20261203 | 2,000 | 975 | 209 | 4 | 2,000 | 960 | 972 | 68 | 52 |
| 20261220 | 500 | 975 | 209 | 4 | 2,000 | 909 | 1,025 | 66 | 67 |

- `pnpm run test` と `pnpm run test:postgres` は両seedで失敗・取消・省略0件。Gateに含む各2,000件は、拒否とエラーも独立の期待値に照らして応答・検査・取引の確定を確認した。別クローンで検証用commitの通常試験975件も合格した。
- `node docs/plan/v2-22/check.mjs`、`node docs/history/check.mjs`、凍結資料のMANIFEST全29件を照合した。夜間設定と全変異試験は未実施。
- `pnpm run bench` と `pnpm run bench:dlp` は既定条件で各3回、失敗0件。`pnpm run eval:dlp` に合格した。これらの部品検査と正式HTTP比較を区別する。
- `pnpm audit --json` は照会時点の92件で全重大度の検出0件。`pnpm run sbom:workspace` の59コンポーネントと依存グラフは[REL-02](REL-02-workspace.cdx.json)と一致した。

## 実サービスと同等性

- `pnpm run test:presidio` で新規起動、両サービス再起動2回、Analyzerのみ、Anonymizerのみの初回一覧は順に156、161、185、100、106 ms。すべて一覧・詳細ともHTTP 200で、各条件の監査2件、Analyzer 31回、Anonymizer 20回を照合した。検出・異常応答・期限・停止とProjectの更新取消も成功。過去の初回期限超過の原因は未特定。
- `pnpm run test:ticket` で詳細・一覧・更新、停止時の拒否と取引取消、復旧後の受領証再送・配送を検証した。
- [事前試験](../plan/rel-11/preflight.mjs) で同等性と実行順を確認した。Analyzer 102回、Anonymizer 0回。CASL基準・統合版ともcursorを101件発行して100件保持し、監査101件を確認した。事前試験の値は正式HTTP比較に使用しない。

## 配布物の固定と再導入

[REL-07](../plan/rel-07/publication.md) に従い `pnpm run package:check -- --offline` で通常版・候補版（`--candidate`）の標準・PG付き（`--ticket-postgres`）を検査した。4構成とも合格し、`node scripts/check-distribution.mjs` で各組を照合した。型、Node、Web、Quickstart、PGでのTicketとProjectを含む。

- [梱包ハッシュ](REL-14-e323125/archives.md)、[配布用SBOM](REL-14-e323125/distribution.cdx.json)、NOTICEは前候補と一致した。新たに作った13製品のtarballは標準・PG付きの間でも前候補との間でもバイト一致した。
- 候補の別クローンで `consume.mjs` に `--adr-072` を指定し、保存原本を空の3構成に[再導入](REL-14-e323125/peers.json)した。標準とPG付きは各13製品176ファイル、Gateway単体は2製品40ファイル。原本の35ファイルはリポジトリ外で書込みを制限し、ハッシュと実ファイルを再照合した。
- 前候補の入力との取り違えを双方向で拒否した。前候補の保存物、今回のコピーのNOTICE、SBOM、照合結果、入力ハッシュ一覧、Gateway梱包を1件ずつ変更した場合も拒否した。

## Linux x64での正式検証

[専用run 51038332774](REL-14-e323125-linux.md)は正式測定、障害・復旧、配布物の再導入の全3ジョブが初回で成功した。HTTP判定は **GO**。一覧20件で目標を超えた交互3組目（+9.227 ms）は[リリースノート](../release-notes/0.1.0.md)に掲載した。

## 候補固定時の公開判断

> 後続の[ADR-073](../adr/ADR-073-github-preview.md)で追加レビューを終了し、非公開報告を有効化した。現状は[GitHub用の確認票](../plan/rel-07/github-preview.md)に記録する。

[公開判定](REL-14-decision.md)は **NO-GO**。[非公開窓口](../../SECURITY.md)が未開設で、受付確認、npmのスコープ権限と公開直前の名前確認、固定候補の全体レビューとPOの公開承認が残る。候補固定は公開承認を含まない。
