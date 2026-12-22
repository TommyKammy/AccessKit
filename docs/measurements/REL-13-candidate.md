# REL-13　AccessKit 0.1.0 Developer Preview 候補の再検証

2026-12-22 JST。**判定はNO-GO。** [ADR-064第4節](../adr/ADR-064-first-release-policy.md)は単発と交互3組の一覧・詳細・PATCHそれぞれで、HTTP応答のp95増分を +5 ms以内と定める。**一覧20件の交互2組目が +5.800 ms** となり、12比較のうち1件が不合格だった。欠測はない。別の組の合格、部品の予算検査、[旧候補の合格](REL-11-measurements.md)で相殺しない。

この候補の配布物と[リリースノート](../release-notes/0.1.0-23a07c3.md)は照合用に保存し、公開を停止する。追加の性能追求は保留のまま。再測定、実装の最適化、基準の変更はしていない。旧候補の初回NO-GOと修正版の計測欄GO、旧Week 6の判定も維持する。

## 固定した版

| 項目 | 識別値 |
|---|---|
| 製品 | [23a07c32fccb500d1ff964e39c59c7893ffd9901](https://github.com/TommyKammy/AccessKit/commit/23a07c32fccb500d1ff964e39c59c7893ffd9901) |
| tree | `2ee74977a5162880c4580392d19f61ffe9a56d42` |
| 製品lock | SHA-256 `8f204a84995fd16e7f9aaca9df145a8256bea5908ac01673bc1ed953ad6ff896`。[入力13件](REL-13-inputs.sha256)を候補から再作成 |
| 専用ジョブ・測定器 | [f2be58c8a626ad4adafcdb7739e0e216f749c9c5](https://github.com/TommyKammy/AccessKit/commit/f2be58c8a626ad4adafcdb7739e0e216f749c9c5)。[run 50956712188](https://github.com/TommyKammy/AccessKit/actions/runs/50956712188)、試行1 |
| 照合手順 | [REL-13の手順](../plan/rel-13/README.md)。後続コミットの文書、配布用SBOM、検証結果は製品に含めない |

## Linux x64での正式HTTP測定

[測定ジョブ](https://github.com/TommyKammy/AccessKit/actions/runs/50956712188/job/157309095666)はUbuntu 24.04、Node 26.13.0、pnpm 12.23.0、使い捨てPG 17.12、固定版の実Presidioを使用。[REL-11の規約](../plan/rel-11/README.md)で同時要求1、単発と交互3組を順に実行した。AはCASL基準、Dは統合版。単位はms。表示は小数第3位まで、差と判定には丸め前の値を使う。

| 組 | 操作 | A p95 | D p95 | D−A |
|---|---|---:|---:|---:|
| 0 | list | 96.057 | 94.109 | -1.948 |
| 0 | detail | 12.993 | 12.987 | -0.006 |
| 0 | patch | 18.429 | 18.639 | +0.210 |
| 1 | list | 90.476 | 95.284 | +4.807 |
| 1 | detail | 12.183 | 12.562 | +0.379 |
| 1 | patch | 17.891 | 18.060 | +0.169 |
| 2 | list | 92.101 | 97.902 | +5.800 |
| 2 | detail | 13.168 | 11.881 | -1.287 |
| 2 | patch | 18.547 | 18.279 | -0.268 |
| 3 | list | 92.080 | 95.837 | +3.756 |
| 3 | detail | 12.979 | 12.473 | -0.506 |
| 3 | patch | 18.094 | 17.881 | -0.213 |

実検査系列は一覧10件、詳細、PATCHを各25回測定した。次の18件のp95はいずれも上限300 ms以内。

| 組 | 資源 | 一覧 | 詳細 | PATCH |
|---|---|---:|---:|---:|
| 1 | Ticket | 48.088 | 11.215 | 18.644 |
| 1 | Project | 53.027 | 12.472 | 19.989 |
| 2 | Ticket | 48.392 | 12.204 | 17.892 |
| 2 | Project | 51.428 | 11.916 | 17.215 |
| 3 | Ticket | 48.529 | 12.272 | 16.666 |
| 3 | Project | 52.348 | 11.097 | 17.160 |

- 同等性確認後、全42系列を完了。測定7,650要求、準備を含めて監査8,424件、Analyzer 60,096回、個別検査の最長45.319 ms。同等性の102回を含むと60,198回。Anonymizerは0回。
- [原票と判定のSHA-256](REL-13-evidence.sha256)を保存した。artifact `17503779785` のZIPはSHA-256 `e63ae4ea17b52bf22061992ba3bd5f37d58a08fe50e146adabf5a29cb9f8e148`。取得時にGitHubのdigestと照合した。保持期間は30日。原票とZIPはリポジトリ外にも保存した。
- 固定候補で `node scripts/check-measurements.mjs` を再実行し、終了1、`failed=["2/list"]`、`missing=[]` を再現。判定JSONは保存値とバイト単位で一致。[補助検査](../plan/rel-11/check_samples.py)で実行元、要求・監査・検査件数、p95と個別期限を再計算した。旧版と新版の原票を取り違えた場合は双方向で拒否した。
- 一覧のSQLは正常系で双方16文。詳細とPATCHでCASL基準に各4文多いという[REL-12 R-01の制限](REL-12-review-fixes.md)は維持する。今回の一覧の超過原因は特定していない。

## ローカル回帰

macOS arm64、Node 26.13.0、pnpm 12.23.0。系列別に固定候補を新規にチェックアウトし、`pnpm install --offline --frozen-lockfile --ignore-scripts` で導入した。旧6パスの不在、開始・終了時の候補と入力を確認。PGは使い捨ての17.12 UTF8を使用した。

`pnpm run build` 後、各設定で `pnpm run test` と `pnpm run test:postgres` を実施。失敗・取消・省略は各0件。生成HTTPはGateの内数で、追加seedでも最低2,000件を維持した。

| AK_SEED | AK_RUNS | 通常 | 実PG | Gate | 生成HTTP | 許可 | 拒否 | 期待した503 | PATCH確定 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 20261203 | 2,000 | 940 | 179 | 4 | 2,000 | 960 | 972 | 68 | 52 |
| 20261220 | 500 | 940 | 179 | 4 | 2,000 | 909 | 1,025 | 66 | 67 |

- `pnpm run test:presidio` と `pnpm run test:ticket` が合格した。準備判定6件。新規起動、両サービス再起動2回、Analyzer単独、Anonymizer単独で最初のContactページは138、136、113、169、121 ms。各条件ともTicket初回一覧・詳細は200、Analyzer 31回、Anonymizer 20回、監査2件。英語の検出・非検出各3件、不正応答・期限・停止各2件、Projectの一覧マスクと更新取消、Ticketの停止時取消と再起動後の受領証再送・配送も確認した。
- [事前試験](../plan/rel-11/preflight.mjs)で同等性確認、A・D各101回の発行と直近100件の保持を照合した。正式測定には含めない。
- `pnpm run bench` と `pnpm run bench:dlp` は各3回、既定1,000サンプル。7・30シナリオの失敗は各0件。HTTPの正式基準とは別の部品検査。
- 保証照合表、旧履歴の参照、凍結29件を照合した。公式npmへの `pnpm audit --json` は照会時点で92件、全重大度0件。開発用SBOMの59コンポーネントとグラフは[REL-02](REL-02-workspace.cdx.json)と一致した。

## Linux x64での障害・復旧試験

[障害試験ジョブ](https://github.com/TommyKammy/AccessKit/actions/runs/50956712188/job/157309095063)は測定の終了後に別runnerで実施し、合格した。起動5条件は上記の順で151、124、122、124、142 ms。初回一覧・詳細は全条件で200。英語の検出、応答異常、期限、停止、Projectの更新取消、Ticketの停止・復旧と再送・配送を確認した。seed 20261203、2,000回設定で実PG 179件、Gate 4件が合格。生成HTTP 2,000件の内訳は同設定のローカル結果と一致した。通常CI全体、夜間設定、Linuxでの再導入はこの専用ジョブの対象外。

## 配布と再導入

通常と候補の各標準・PG付きについて、候補から `pnpm run package:check -- --offline` を計4構成で実行した。`node scripts/check-distribution.mjs` で各組の一致を照合し、候補の実物を3構成に再導入した。結果は全構成で合格。

| 記録 | 確認内容 |
|---|---|
| [候補の梱包と実行時lock](REL-13-archives.md) | 13製品、20入口。照合一覧のSHA-256は `bca2d76c0f66c8d4049ee509b1c4ad458b600b6baf7c1e8d0a1ed1a14cee3e88`。標準・PG付きで全13梱包、SBOMとNOTICEが一致 |
| [再生成した配布用SBOM](REL-13-distribution.cdx.json) | 13製品と外部19件。旧REL-09の保存物との差はGatewayのSHA-256とSHA-512。Gatewayの内容変更に伴い実行時lockのハッシュは3件とも変わった。審査済みテンプレートとNOTICEは不変 |
| [利用側の実体とpeer](REL-13-peers.json) | 標準・PG付きは各13製品176ファイル、Gateway単体は2製品40ファイル。公開入口、型、Quickstart、Node、Web向けbundle、workerd、Ticket・Projectの再生成、PG付きのHTTP・監査配送を確認 |
| 取り違えの検査 | REL-09とREL-13の候補を入れ替えると入力照合を拒否。隔離したコピーでSBOM、NOTICE、梱包一覧、Gatewayのtarballを1件ずつ変更すると各検査が停止。保存原本は再照合に合格 |

### 旧版の残件と今回の扱い

- [DOC-17第5.1節](DOC-17-review-findings.md)のR-06は統合版の登録経路と回帰試験専用の旧経路を区別した。R-07の1 MiBとR-12の低水準API・catalogの注意点を[リリースノート](../release-notes/0.1.0-23a07c3.md)に反映した。[RV-05](RV-05-list-version.md)の一覧の版とcursorの条件も現行実装で確認した。
- R-14は[ADR一覧](../adr/README.md)と[実装](../../packages/dlp-secretlint/src/index.ts)の版がともに `3+secretlint.14.1.0`。[README](../../README.md)から現行の配布範囲を参照できる。旧G1-03dの訂正はDOC-17で記録済み。ルートの[NOTICE](../../NOTICE)と配布用SBOMを照合した。ADR-048の採否は保留中で、Retracedの実結合は初回配布に含めない。
- [REL-12 R-06と追加レビュー](REL-13-review.md)は上記の旧版R-06とは別の判断。担当モデルと対象範囲を個別に記録した。REL-13 R-07は証拠の補足で解消。詳細の監査が残らない条件（R-08）と401の分類差（R-09）は再現し、継続課題とした。

## 公開停止時の引継ぎ

[中止手順](../plan/rel-07/publication.md)に従い、候補一式と正式測定の原票をリポジトリ外で他候補と分離した。標準構成を含め、公開用の保管原本や承認対象に指定していない。公開操作は0件。非公開の報告窓口は未開設。公開名の再照会、スコープ権限の確認、実ホストの観測と切替、公開判定の承認は行っていない。REL-14のGO提案とREL-15には進まない。
