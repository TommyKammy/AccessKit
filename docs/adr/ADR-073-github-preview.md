# ADR-073 | 初回 Developer Preview の GitHub 公開と npm 配布の分離

- 状態　**accepted**（2026-12-22 JST、PO決定）。下書きの準備まで承認済み。タグ作成と公開の承認は未取得。
- 対象　[AccessKit 0.1.0 の製品候補 e323125](../measurements/REL-14-e323125-candidate.md) とその GitHub Pre-release に限定する。
- 関連　[ADR-064 §4](ADR-064-first-release-policy.md)、[ADR-072](ADR-072-preview-http-performance.md)、[初回リリース計画](../plan/first-release.md)、[公開判定](../measurements/REL-14-decision.md)。

## 1. 背景と選択

POは追加の独立レビューを終了し、npm公開を保留した。GitHubのソースから評価できるよう、GitHub Pre-release の準備だけを先行する。従来の [REL-07](../plan/rel-07/publication.md) ではnpm全件の照合後にGitタグとGitHub Releaseを扱うため、今回の経路と承認範囲を分ける。

| 選択肢 | 判断 |
|---|---|
| npm公開と同時にGitHubで公開 | スコープと公開権限が未確認の間はソース版も公開できない。今回は見送る |
| GitHubのソース版を先行 | 採択。既存のQuickstartを利用でき、レジストリへの書込みも不要 |
| GitHubでもnpm向けtarballを配布 | 採用しない。パッケージの外部配布は保留する |

## 2. 変更する条件

1. **追加レビューを終了する。** [方針C](../measurements/REL-13-R06.md)とADR-064 §4のうち、この候補全体への追加の独立レビューをGitHub公開の条件から外す。過去のレビューと是正履歴、[同一候補のCI](https://github.com/TommyKammy/AccessKit/actions/runs/51037024779)、[正式検証](../measurements/REL-14-e323125-linux.md)を判断材料にする。実施していない全体レビューは未実施と明記し、過去のモデル記録の制限と未検出の問題が残る可能性を公開判断に含める。既知の重大な問題の放置や、機械検証の省略を認めない。
2. **報告にはGitHub Private Vulnerability Reportingを使う。** [窓口](../../SECURITY.md)の担当はTommyKammy。初回応答は3営業日以内を目標とし、公開後は最新のDeveloper Previewを対象とする。設定・導線の確認と実際の非公開受領・通知確認は別に記録する。報告本文や非公開情報を記録に含めない。
3. **製品と公開文書を分ける。** 対象コミットは `e323125ea96ce5357bcfbe2495f12d63d663023a`。候補固定後の窓口、判断記録、案内は別コミットで管理する。タグ内の旧案内を補うため、Release本文に有効な窓口と測定結果を直接掲載する。製品、依存、梱包、検証条件が変わらず、対象SHAを動かさない文書変更では正式測定を繰り返さない。対象SHAや検証条件を変えたら再固定・再検証する。
4. **GitHub単独で判断する。** 公開名とスコープ、npmの公開権限、13件のレジストリ反映と公開後の再導入はnpm再開時の条件とする。初回GitHub公開ではソース、[本文](../release-notes/0.1.0-github.md)、同じ候補のNOTICEとワークスペースSBOMだけを扱う。安定版、npm公開、実ホスト導入の承認は含まない。

## 3. 公開に進む条件

[GitHub用の確認票](../plan/rel-07/github-preview.md)で対象、受付確認、検証結果、制限と添付物を照合する。公開中の案内と実際の窓口の矛盾を解消する。既知の必須条件違反はNO-GO、必要な証跡不足のみならINCOMPLETEとする。条件成立後も、POが明示承認するまでGitタグ作成、下書きの公開、外部への告知を行わない。

npm再開時には、同じ版・スコープの利用可否と配布承認を改めて判断する。GitHubでの承認は転用しない。安定版の条件は別途決める。

## 4. 作業記録

起点は証跡版 `c7b71e1`。設定変更、下書き作成、文書と照合はOpenAI Codex（GPT-6）が担当。POの指示で追加レビューは終了。今回の作業の独立レビューも行っていない。
