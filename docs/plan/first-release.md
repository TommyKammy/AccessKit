# AccessKit 初回リリース計画

**現在地　[REL-14の公開判定](../measurements/REL-14-decision.md)は NO-GO。** [PR #110](https://github.com/TommyKammy/AccessKit/pull/110) 統合後の [`f315bf9`](../measurements/REL-14-f315bf9-candidate.md) を正式候補に固定した。[新候補の検証手順](rel-14-f315bf9/README.md)を適用した。[今回の正式HTTP測定](../measurements/REL-14-f315bf9-linux.md)では一覧2件のp95増分が上限の +5 msを超えた。前候補 `06e553f` の[正式HTTP測定](../measurements/REL-14-linux.md)は全12比較が基準内。旧候補 `23a07c3` の一覧の不合格は当時の記録として保存した。[非公開の報告窓口](../../SECURITY.md)は未開設。公開名13件の匿名照会では同名登録は見つからず、スコープの公開権限は未確認。公開承認は未取得で、REL-15は保留する。

2026-12-22にPOが[REL-12 R-06の方針C](../measurements/REL-13-R06.md)を採択した。過去の一部の実装について担当モデルを特定できないことを受容し、追加調査を終了した。固定候補 `06e553f` の[製品全体の独立レビュー](../measurements/REL-14-review.md)は **REQUEST_CHANGES**。[修正候補16b250d](../measurements/REL-14-r17-r40.md)でP1の2件を是正し、同じ担当モデルの差分再確認が完了した。POは両件の解消を承認し、残るP2・P3の修正を選択した。[25件の修正とローカル検証](../measurements/REL-14-p2-p3.md)を完了した。製品差分 `daf011c` を含む新候補の全体レビューは未実施。

[開発・検証ガイド](../README.md)からソースで動作を確認できる。[現候補のリリースノート](../release-notes/0.1.0.md)と[旧候補の記録](../release-notes/0.1.0-23a07c3.md)を分けた。追加の性能追求は保留を維持する。公開候補の判定、POの公開承認、実ホスト導入は個別に扱う。

2026-12-21、POが [ADR-064](../adr/ADR-064-first-release-policy.md) を提案どおり採択した。REL の番号は作業を分けるための案で、GitHub Issueの登録や公開の承認を示さない。移植中の分離は[当時の統合計画](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/plan/upstream-integration.md)に記録した。

## 次の正式候補に進む条件

2026-12-22 JST、POは性能追求を保留したまま初回版の受入基準を見直す方針を採択した。[ADR-072案](../adr/ADR-072-preview-http-performance.md) は一覧20件のp95増分について +5 ms を目標（超過時は開示必須）、+10 ms を各組の上限とする。詳細・PATCHの +5 ms、応答と検査の300 ms、保護・監査・復旧の条件は維持する。

1. POが数値と適用方法を決定する。現時点の基準は [ADR-064 第4節](../adr/ADR-064-first-release-policy.md)。`f315bf9` のNO-GOを維持し、同じ原票の判定を変更しない。
2. 採択時は製品機能の凍結を維持し、別版の測定規約、判定器、標本照合、境界試験、専用ジョブ、文書を先に揃える。現行の検証ブランチを再実行しない。
3. 新候補と配布物を固定して再検証し、第4節の独立レビューと公開判定に進む。非公開報告窓口とnpmの権限確認は並行して進められる。

## 1. 方針から統合実装まで

| 作業 | 成果物と完了条件 |
|---|---|
| V2-09 初回リリース方針 | 採択済み。0.1.0の提供範囲、公開候補作成前の二重構成の解消、公開と実ホスト導入の判定を確定 |
| V2-10 統合アーキテクチャ | [ADR-065](../adr/ADR-065-unified-architecture.md) と[移植対応表](v2-10/migration-map.md)を2026-12-21にPOが提案どおり採択。既存13単位と定義用contract、個別承認のPresidio adapter、移植順と削除条件を決定 |
| V2-11 公開API | [ADR-066](../adr/ADR-066-public-api.md)と[公開API仕様](v2-11/public-api.md)で入口・型・エラー、ホストの責任、内部専用の機能を定義。[Ticketの5経路を現行tarballで検証](../measurements/V2-11-public-api.md)。2026-12-21にPOが提案どおり採択 |
| V2-12 実行環境 | [ADR-067](../adr/ADR-067-runtime-support.md) と[検証表](v2-12/runtime-matrix.md)でNode 26.13.0以上の26系、PG 17.12以上の17系、Web標準とホストの境界、CIの組合せを決定。[現行構成の検証](../measurements/V2-12-runtime.md)を実施。2026-12-21にPOが提案どおり採択 |
| V2-13 対象外の扱い | [ADR-068](../adr/ADR-068-deferred-mcp-delegation.md) と[保存表](v2-13/deferred-mcp.md)でMCP・委任の試験を選別。[固定履歴の復元と本人HTTPでの拒否](../measurements/V2-13-scope.md)を確認。2026-12-21にPOが提案どおり採択。再開前にADR-036と公開範囲を再審査する |
| V2-14 契約生成 | [資源定義と生成器](v2-14/contract.md)をルートに移植。旧workspaceを除いた状態で生成物、独立した期待表、配布物を[照合済み](../measurements/V2-14-contract.md)。構造化データの実行時保護はV2-16で検証した |
| V2-15 認可 | [主体の検証・候補ルールの選択](v2-15/authorization.md)をcoreに集約。必須拒否、項目上限、独立モデル・実体評価・一覧SQLの一致、失効と並行変更を[検証済み](../measurements/V2-15-authorization.md) |
| V2-16 保護 | [ADR-069](../adr/ADR-069-structured-read-protection.md)を採択。[構造化読取と部分マスク](v2-16/protection.md)を実装。全63通りの項目許可、未分類・未知項目の拒否、必須検査、封印と配布物を[検証済み](../measurements/V2-16-protection.md) |
| V2-17 DLP | [固定検査と外部検査の契約](v2-17/dlp.md)を整理し、旧workspaceなしで実Presidioの起動5条件、検出・停止・応答不正・期限超過を[検証済み](../measurements/V2-17-dlp.md)。D3未承認のためadapterは検証専用 |
| V2-18 強制処理 | [4操作の要求と期限を統合](v2-18/enforcement.md)し、PATCH後の保護の重複を解消。[実DB・実サービスを検証済み](../measurements/V2-18-enforcement.md)。[ADR-070](../adr/ADR-070-private-route-registration.md)採択。FacadeをGatewayに移し、13単位に統合。経路登録を非公開化 |
| V2-19 DBと監査 | [取引と配送の復旧手順](v2-19/db-and-audit.md)を整備。取引内の再確認、期限、取消、応答喪失後の照合と再送、未配送記録の保持、配送再開を[実DBで検証済み](../measurements/V2-19-db-and-audit.md) |
| V2-20 参照ホスト | [Ticket参照ホスト](../../examples/reference-host/README.md)に設定・生成・DDL・配送を集約。設計文書なしで実tarballから生成し、4操作と配送を[実DBで検証済み](../measurements/V2-20-ticket-host.md) |
| V2-21 第2資源 | [Project](v2-21/project.md)を製品コードの変更なしで構成。項目・権限の違い、分類変更後の開示・更新・再送・監査を[実DBと実tarballで検証済み](../measurements/V2-21-project.md) |

## 2. 移植を確認してから削除する

各作業で「元の保証・受入ID → 統合後の契約と実装 → 独立した試験 → 実行結果 → 削除可否」を更新する。[Ticket統合契約](v2-05/ticket-contract.md) と [INV一覧](v0.1/docs/12_Security_Invariants.md) を起点に、意図した変更と未確認の差を区別する。

| 作業 | 完了条件 |
|---|---|
| V2-22 保証の照合 | [受入51件・INV・旧試験36ファイルの対応](v2-22/guarantees.md)と対象外の再開条件を整理。[旧比較19件と撤回の結果](../measurements/V2-22-guarantees.md)を記録。差10件は説明済み。当時の削除保留はV2-23〜26で解消 |
| V2-23 試験の移植 | [共通更新試験・旧比較の期待値・計測手順](v2-23/migration.md)を移設。旧3ディレクトリなしで本人HTTP生成2,000件、固定・実列・障害注入を[検証済み](../measurements/V2-23-migration.md)。旧判定器は固定履歴から復元 |
| V2-24 workspace統合 | [製品13単位と参照ホスト](v2-24/workspace.md)のworkspace・lockfile・ビルド・依存境界を一本化。[公開依存86件と利用側3構成を再審査](../measurements/V2-24-workspace.md)し、旧配置なしで検証済み |
| V2-25 CI再編 | [統合CIを6ジョブに分割](v2-25/ci.md)。通常・夜間・旧seedと実サービス、実tarballのWeb動作、性能・メモリ、監査を[ローカル検証](../measurements/V2-25-ci.md)。[PR #106](https://github.com/TommyKammy/AccessKit/pull/106)で通常・夜間設定と比較用2本を確認 |
| V2-26 重複削除 | [旧資料の復元](v2-13/deferred-mcp.md)、実PGでの撤回と[新規チェックアウトの検証](../measurements/V2-26-cleanup.md)を実施。製品workspaceとCIを一本化し、旧セッション入口を試験専用に隔離 |
| V2-27 文書整理 | [現行手順](../README.md)と[旧設計・レビューの履歴](../history/README.md)を分離。[作業規約](../../AGENTS.md)を更新し、[新規環境・出典・凍結資料を検証](../measurements/V2-27-guides.md) |

## 3. 配布準備と公開

| 作業 | 完了条件 |
|---|---|
| REL-01 配布仕様 | [13単位の名前、版、Node範囲、入口とpeer](rel-01/distribution.md)を定め、公開防止を維持して[実tarballと利用側3構成を検証](../measurements/REL-01-distribution.md) |
| REL-02 公開境界 | [廃止2入口の実行・型の解決拒否と20入口の照合](../measurements/REL-02-boundaries.md)。梱包内容、内部API、試験用機能、合成データの混入を検査 |
| REL-03 導入 | [Quickstart](../quickstart.md)で実tarballを空の利用側に導入し、許可・拒否・設定失敗・再導入を[検証](../measurements/REL-03-quickstart.md) |
| REL-04 API文書 | [APIガイド](../api/README.md)と[Ticket HTTP API](../api/ticket.md)で利用例と認証・認可の責任分担を示し、[配布物で検証](../measurements/REL-04-api.md) |
| REL-05 セキュリティ文書 | [保護の限界、対応言語、障害時動作](../security-guide.md)と[報告の案内](../../SECURITY.md)を整備し、[検査設定と照合](../measurements/REL-05-security.md)。PO指定まで窓口は未開設。開設と受付確認が残る |
| REL-06 依存と権利表示 | [ADR-019](../adr/ADR-019-supply-chain-install-policy.md) の固定版・14日ルール・lifecycle script禁止を維持。[配布用SBOM](../measurements/REL-06-distribution.cdx.json)と[NOTICE](../../NOTICE)を生成。[19依存の権利表示と公開名13件を照合](../measurements/REL-06-dependencies.md)。公開済み同名登録なし。スコープ権限は未確認 |
| REL-07 公開手順 | [許可リスト](../../release/preview.json)に限定した候補の梱包・再照合を[検証](../measurements/REL-07-preflight.md)。ソースと通常梱包は非公開のまま。[公開手順](rel-07/publication.md)にスコープ権限と公開名の再確認、公開前の中止、部分反映時の停止を記載 |
| REL-08 運用と復旧 | [中断・誤配布と監査配送の復旧手順](rel-08/recovery.md)に影響範囲、告知案、修正版と再開判断を記載。[オフライン照合と実DBの検証](../measurements/REL-08-recovery.md) |
| REL-09 候補固定・回帰 | [候補コミットと依存、梱包の照合手順](rel-09/README.md)を用意し、[回帰結果](../measurements/REL-09-regression.md)をADR-064第4節に対応付けた |
| REL-10 利用側検証 | [保存した候補を空の3構成に再導入](rel-10/README.md)。[公開入口、型、peer、Web、Quickstart、TicketとProjectの実HTTPを照合](../measurements/REL-10-consumer.md)。Linux x64での確認は残る |
| REL-11 性能・障害 | [専用ジョブと再照合手順](rel-11/README.md)。[Linux x64の正式測定と障害試験](../measurements/REL-11-measurements.md)で初回NO-GOを保存。cursor保持件数の照合修正後は12差が上限内、障害・復旧試験も合格 |
| REL-12 独立レビュー | [指摘と修正記録](../measurements/REL-12-review-fixes.md)。R-01はHTTP比較の制限を明記する方針をPOが採択。R-02〜05はコメント、[レビュー指示書](../review/v0.1-independent-review.md)、ADRの例、試験の参照を修正 |
| REL-13 候補確定 | [固定と再検証](rel-13/README.md)、[配布用SBOM](../measurements/REL-13-distribution.cdx.json)、[レビュー範囲](../measurements/REL-13-review.md)、[当時のリリースノート](../release-notes/0.1.0-23a07c3.md)を記録。[正式測定の不合格](../measurements/REL-13-candidate.md)により公開手続きは停止。[詳細の決定監査](../measurements/REL-13-audit-fixes.md)は `3370942` の再レビューでR-08・09解消。Projectの実PG回帰を `c65c351` で常設化。[Gemini追加レビューに対する修正](../measurements/REL-13-gemini-fixes.md)は `f209a12`。再レビューで残った[R-15・16と文書の修正](../measurements/REL-13-follow-up.md)は `3e5a364`。再レビューを受けて[一覧の期限切れと終了処理](../measurements/REL-13-list-finish.md)を `fab6247` で修正。独立再レビューは合格。実Presidioの初回期限超過は後続の検証では再現せず、原因は未特定 |
| REL-14 判定 | [判定記録](../measurements/REL-14-decision.md)に既知の不合格、不足証拠、POの承認状況と再判定手順を記載。[公開名と版](../measurements/REL-14-names.jsonl)を照合。[旧候補の検証](rel-14/README.md)と[現候補の検証](rel-14-f315bf9/README.md)を分離。`f315bf9` の測定不合格を維持する。次候補では性能条件の事前決定、全体レビュー、非公開窓口の掲載・受付、スコープ権限を含めて再判定する |
| REL-15 公開 | 明示承認された候補・版・対象だけをタグ、GitHub Release、npm配布に反映し、公開物の同一性と新規導入を確認する |

## 4. 0.1.0の開発凍結とレビュー終了条件

2026-12-22 JST、POが採択。製品差分 `daf011c` で機能開発を凍結し、R-17〜43をまとめたPRを初回版の最終製品PRとする。追加機能、性能追求、軽微な改善は次版以降に回す。公開判定は引き続き [ADR-064 第4節](../adr/ADR-064-first-release-policy.md) に従う。

1. PRのCIと並行して、非公開の報告窓口の指定・開設・受付確認とnpmのスコープ・公開権限の確認を進める。受付内容や資格情報は記録に含めない。
2. マージ後に正式候補、lock、配布原本とハッシュを固定する。同一候補で回帰、Linux x64での正式HTTP測定・障害試験、保存した配布物の再導入と依存・配布の照合を行う。旧候補の合格を転用しない。
3. [方針C](../measurements/REL-13-R06.md)に従い、正式候補と証跡を対象に製品全体の独立レビューを1回行う。PO指定のGemini系列を使い、実施時のモデル名と確認範囲を記録する。今回のP2・P3だけの事前レビューや複数モデルによる重複レビューは行わない。
4. [DOC-16 第3.6節](../measurements/DOC-16-independent-review-plan.md)に従い、P0・P1は修正し、同じ担当が差分を再確認した後にPOが解消を確認する。新たなP2はPOが1件ずつ判断し、必須条件を満たす範囲で制限をリリースノートに明記して次版へ回すか、修正する。P3は次版の課題に記録する。製品変更時は候補を再固定し、必要な検証をやり直す。
5. 未解消のP0・P1がなく、全P2の判断と対応が完了し、未検証範囲・残余リスクを明記した時点でレビューを終了する。必須条件の違反や証跡不足があれば公開を止める。全条件を満たし、POが対象と配布先を明示承認した後に限り、[公開手順](rel-07/publication.md)に沿ってREL-15へ進む。

この方針の記録はOpenAI Codex（GPT-6）が担当。記録自体の独立レビューは未実施。
