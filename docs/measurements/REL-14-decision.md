# REL-14　AccessKit 0.1.0 Developer Preview の公開判定

2026-12-22 JST。[ADR-073](../adr/ADR-073-github-preview.md)を適用した。**GitHub Pre-release は限定例外付きで公開済み。npm公開は保留。** 受領・通知が未検証のため従来の判定は INCOMPLETE だった。POが GitHub 版 `v0.1.0` に限り両項目を公開後に繰り延べ、固定候補へのタグ作成と公開を承認した。

## 現在の公開判断

- **GitHub**　[公開確認票](../plan/rel-07/github-preview.md)に従い、2026-12-22 21:24:45 JST に [v0.1.0](https://github.com/TommyKammy/AccessKit/releases/tag/v0.1.0) を公開した。タグは `e323125` を指す。公開後の本文・添付2件の照合と公開ソースからのQuickstartが成功した。固定候補への追加レビューは終了し、未実施の範囲を[本文](../release-notes/0.1.0-github.md)に明記した。
- **報告窓口**　2026-12-22 20:14 JST に GitHub Private Vulnerability Reporting を無効から有効に変更した。設定の再取得と[公開画面の報告ボタン](https://github.com/TommyKammy/AccessKit/security/advisories)で確認した。[PR #112](https://github.com/TommyKammy/AccessKit/pull/112)のマージ後、同日20:40 JST に既定ブランチの[案内](../../SECURITY.md)と[公開ページ](https://github.com/TommyKammy/AccessKit/security/policy)を照合した。未開設の記載は解消し、窓口の有効化も再確認した。同日20:43 JST、POの指定でテスト送信を保留した。非公開報告の受領と担当者への通知は未検証。
- **npm**　PO判断で公開を保留した。スコープ、公開権限、13件の名前の再確認は[再開時の条件](../plan/rel-07/publication.md)とする。GitHub単独の可否には含めない。
- **次の判断**　非公開報告のテストは送信を保留する。POの再開指示後に、担当者の受領と同じ報告の通知を個別に確認する。

[PR #112のCI](https://github.com/TommyKammy/AccessKit/actions/runs/51045917933)と[統合後のmain（`5523124`）のCI](https://github.com/TommyKammy/AccessKit/actions/runs/51047884280)は各7件成功。[PR #113統合後のmain](https://github.com/TommyKammy/AccessKit/actions/runs/51052683069)も7件成功。統合と窓口の確認、公開、公開後の検証・記録はOpenAI Codex（GPT-6）が担当。POの指定により追加の独立レビューは実施していない。

| 対象 | 判定と根拠 |
|---|---|
| [固定候補 `23a07c3`](REL-13-candidate.md) | **NO-GO**。一覧20件の交互2組目でHTTP応答のp95増分が +5.800 ms。上限 +5 msを超えた。公開用原本には指定しない |
| [PR #108](https://github.com/TommyKammy/AccessKit/pull/108) 統合後の [main `93d8a27`](https://github.com/TommyKammy/AccessKit/commit/93d8a2744118fe17d6fe38e08fad3edf88c281fd) | 当時は次候補の固定前で、正式性能の証跡は **INCOMPLETE**。旧候補の測定値は適用しない |
| [PR #109統合後の正式候補 `06e553f`](REL-14-candidate.md) | [正式HTTP測定](REL-14-linux.md)は **GO**。12比較のp95増分と実検査18系列はすべて上限内。[今回のリリースノート](../release-notes/0.1.0-06e553f.md)に制限を記載 |
| [PR #110統合後の正式候補 `f315bf9`](REL-14-f315bf9-candidate.md) | [正式HTTP測定](REL-14-f315bf9-linux.md)は **NO-GO**。一覧20件のp95増分が交互1組目で +5.109 ms、3組目で +6.312 msとなり、上限 +5 msを超えた |
| [PR #111統合後の正式候補 `e323125`](REL-14-e323125-candidate.md) | [正式HTTP測定](REL-14-e323125-linux.md)は **GO**。一覧20件の交互3組目のみ目標を超え、+9.227 ms。上限 +10 ms 以内で開示済み |
| 現候補の公開条件 | [GitHub用確認票](../plan/rel-07/github-preview.md)を適用する。過去の候補の判定は維持する |

## PR #111 統合後の正式候補 e323125

[候補の固定・回帰・配布物検証](REL-14-e323125-candidate.md)と[リリースノート](../release-notes/0.1.0.md)を更新した。製品・参照ホストの実装と配布物は前候補と同一。[ADR-072](../adr/ADR-072-preview-http-performance.md)のHTTP比較は全12差が上限内。[Linuxでの障害・復旧試験と保存配布物の再導入](REL-14-e323125-linux.md)も初回で成功した。[方針C](REL-13-R06.md)で記録した過去の制限を維持し、GitHub公開には冒頭の条件を適用する。

---

以下は各時点の記録。窓口、追加レビュー、公開先に関する現在の判断は冒頭を参照。

## PR #110 統合後の正式候補 f315bf9

[新候補の固定と再検証](REL-14-f315bf9-candidate.md)でmainの通常CI、回帰、実サービス、配布と保存物の再導入が成功した。[f315bf9のノート](../release-notes/0.1.0-f315bf9.md)に変更と制限を記載した。Linux x64での障害・復旧、保存した梱包の再導入も成功した。正式HTTP測定は42系列に欠測がなく、12比較のうち2件が上限を超えた。通常CIの合格や前候補の測定値で代替しない。[方針C](REL-13-R06.md)による新候補の独立レビューは未実施。非公開の報告窓口と受付確認、npmの公開権限と公開直前の名前確認、POの公開承認が残る。以下は各候補の記録時点の判定であり、今回の実績に加算しない。

### 性能基準の見直し

2026-12-22 JST、POは[ADR-072](../adr/ADR-072-preview-http-performance.md)を提案どおり採択した。追加の最適化は保留する。今回の上限超過2件とNO-GOは維持する。新たに固定する初回版の候補では[専用の測定手順](../plan/rel-14-adr-072/README.md)で一覧20件の増分を各組 +10 ms 以内とし、+5 ms を超えた全組の開示を確認する。当時の測定結果を次の候補に転用しない。

## 固定候補 06e553f の再判定

**公開はNO-GO。** 検証用のpushは `514bf0e` まで。以後の証跡は製品・lock・梱包を変更しない。旧候補と今回の測定値は合算しない。

| ADR-064 第4節 | 今回の結果 |
|---|---|
| 構成と再利用 | [Ticket・Projectと梱包試験](REL-14-candidate.md)は成功。Projectの生成物と起動時照合の範囲について[独立レビュー](REL-14-review.md)の判断が残る |
| 契約と保護 | 2 seedで各955件、実PG 203件、Gate 4件が成功。各2,000件の生成HTTPで正常な許可を確認し、期待値との差は0件。独立指摘のすべての条件を網羅していない |
| 結合と復旧 | [障害・復旧試験](REL-14-linux.md)と監査照合が成功。過去のPresidio初回超過は原因未特定。期限と監査に関する指摘を別途確認する |
| 性能と検査予算 | [正式HTTP測定](REL-14-linux.md)はGO。部品予算の既定試験は成功したが、DLPの短文一覧の代表性に制限がある |
| 配布 | 標準・PG付きの[13製品のハッシュ](REL-14-archives.md)と[SBOM](REL-14-distribution.cdx.json)、NOTICEが一致。空の3構成で再導入が成功した。匿名での公開名照会とスコープ権限の確認は別で、後者は未了 |
| レビューと説明 | [Geminiによる製品全体の独立レビュー](REL-14-review.md)は **REQUEST_CHANGES**。新規指摘への対応とPO判断が必要。[リリースノート](../release-notes/0.1.0-06e553f.md)に制限を記載。非公開受付も未開設 |

## 固定後の修正状況

[修正候補16b250d](REL-14-r17-r40.md)でR-17・R-40の差分再確認が完了した。POが両件の解消を承認。[残る25件の修正記録](REL-14-p2-p3.md)にP2・P3の各判断と `daf011c` のローカル検証を示す。固定候補と配布物が異なるため、正式候補の更新時には再固定と再検証を行う。

## 旧候補の照合とPR #108時点の差分

- [REL-13の手順](../plan/rel-13/README.md)で `23a07c3` を別途チェックアウトし、`verify.sh --inputs`、凍結lockでのオフライン導入（`--ignore-scripts`）、`verify.sh --artifacts` を実施。commit・tree、[入力13件](REL-13-inputs.sha256)、標準とPG付き各13件の[保存梱包](REL-13-archives.md)、SBOM・NOTICEを再照合した。
- [正式測定 run 50956712188](https://github.com/TommyKammy/AccessKit/actions/runs/50956712188)の[原票と判定](REL-13-evidence.sha256)はSHA-256が2件とも一致。候補の `node scripts/check-measurements.mjs` は終了1、`failed=["2/list"]`、`missing=[]`。保存判定とバイト一致した。`check_samples.py --rel-13` で計測7,650件、監査8,424件、個別検査60,096件、最長45.319 msを確認した。12比較のうち11件と実検査18系列の合格で超過を相殺しない。
- `git diff 23a07c3 93d8a27 -- 'packages/*/src/**' examples/reference-host/src` には製品3ファイル、参照ホスト5ファイルの変更がある。旧入力13件をmainと比較すると製品・利用側lockなど12件が一致し、`.github/workflows/ci.yml` が異なる。正式測定の実行元 `f2be58c` 以降に[補助検査を修正](REL-13-follow-up.md)した。旧候補専用の照合手順やハッシュを次候補に流用しない。

## 公開名・版と権限

[許可リスト](../../release/preview.json)の案は公式npm、`@accesskit` 配下13件、全件 `0.1.0`、公開範囲 `public`、配布タグ `preview`。製品一覧・各manifest・[公開入口の期待値](../../test/consumer/public-surface.json)と照合し、13件の名前と版、ソースの `private: true`、JS入口20件（各 `./package.json` を除く）を確認した。

2026-12-22 07:08 UTC、`node scripts/check-public-names.mjs --registry` で[13件の結果](REL-14-names.jsonl)を保存した。全件が404と `Not found` で、同名の公開登録は見つからなかった。[スコープ検索](https://registry.npmjs.org/-/v1/search?text=scope%3Aaccesskit&size=250)と[組織の公開一覧](https://registry.npmjs.org/-/org/accesskit/package)も各0件。`git ls-remote --tags origin` の結果は0件。

**公開権限は未確認。** 匿名照会では管理主体、非公開の既存名、新規作成・公開権限、認証条件を確認できない。公開担当者は管理画面で確認し、対象、結果、確認時刻と担当者を非公開で保管する。公開資料には結果と記録への参照だけを残す。今回の照会時点から登録状況は変わり得るため、公開直前にも再確認する。

## PR #108時点のADR-064 第4節の照合

[PR先端のCI](https://github.com/TommyKammy/AccessKit/actions/runs/50994965803)は7ジョブ成功。先端 `8a1568a` とマージ後の `93d8a27` は同じtree `20363a449e7c48c4e98e34029e55e1877e48def9`。[mainのCI](https://github.com/TommyKammy/AccessKit/actions/runs/50996965209)は[通常のpush設定](../../.github/workflows/ci.yml)で実行し、製品6ジョブと集約1ジョブがすべて成功した。以下は次候補の再検証に向けた照合結果である。

| 項目 | mainで確認した範囲 | 再判定に必要なこと |
|---|---|---|
| 構成と再利用 | [統合後の構成](V2-26-cleanup.md)で契約生成、型、境界、Ticket・Projectの検証が成功 | 同じ固定候補から両資源を再生成し、[Projectの分類変更](../plan/v2-21/project.md)と開示・更新・監査を配布物で照合 |
| 契約と保護 | [保証照合表](../plan/v2-22/guarantees.md)と[通常試験](https://github.com/TommyKammy/AccessKit/actions/runs/50996965209/job/157440642561)、[実PG](https://github.com/TommyKammy/AccessKit/actions/runs/50996965209/job/157440643223)を照合。下表の両seedで失敗・取消・省略は各0 | 固定・生成・障害の期待値、正当な許可、誤許可・越境・権限外更新・未検査原文配送が各0件であることを次候補に紐付ける |
| 結合と復旧 | [実サービス](https://github.com/TommyKammy/AccessKit/actions/runs/50996965209/job/157440643104)で起動5条件、Projectの更新取消、Ticketの停止・復旧・再送・配送が成功 | 初回要求を含む障害試験、失効・期限、cursor、決定監査、取消・応答喪失と再送を同一候補のDB記録まで再確認 |
| 性能と検査予算 | [部品予算](https://github.com/TommyKammy/AccessKit/actions/runs/50996965209/job/157440642904)は標準・DLPとも1,000サンプル設定で失敗0件。修正後の[正式HTTP測定](../plan/rel-11/README.md)は未実施 | Linux x64で測定条件と測定器を固定し、一覧・詳細・PATCHの単発と交互3組、実検査p95と個別期限、障害・復旧を確認。上限 +5 msと300 msは維持 |
| 配布 | [通常・候補の梱包](https://github.com/TommyKammy/AccessKit/actions/runs/50996965209/job/157440643221)は標準・PG付きとも成功。[依存監査](https://github.com/TommyKammy/AccessKit/actions/runs/50996965209/job/157440643031)も成功 | [依存と権利](REL-06-dependencies.md)、SBOM・NOTICE、梱包ハッシュと由来、[保存物の空環境への再導入](../plan/rel-10/README.md)をLinux x64を含め再確認。型・peer、Node・Web、Quickstartと公開権限を照合 |
| レビューと説明 | [README](../../README.md)、[API](../api/README.md)、[保護の限界](../security-guide.md)、[中断・復旧手順](../plan/rel-08/recovery.md)あり。窓口未開設。R-06は方針Cで制限を受容 | PO指定の連絡先を掲載して非公開受付を確認。次の正式候補の全体レビューとPO判断を記録し、[旧版の残件](DOC-17-review-findings.md)を含むリリースノートを次候補に合わせる |

| seed | 設定回数 | 通常合格 | 実PG合格 | Gate合格 | 生成HTTP | 更新確定 |
|---|---:|---:|---:|---:|---:|---:|
| 20261203 | 2,000 | 955 | 203 | 4 | 2,000 | 52 |
| 20261220 | 500 | 955 | 203 | 4 | 2,000 | 67 |

実Presidioの初回ページは新規起動、両サービス再起動2回、Analyzer単独、Anonymizer単独の順で223、182、206、198、183 ms。各条件で初回一覧・詳細は200、監査各2件。[修正候補 `fab6247` のローカル初回](REL-13-list-finish.md)ではAnonymizer単独再起動後に300 msの期限に到達した。単独再検証と今回のCIでは再現しなかった。原因と再発防止は未確認。

## 候補固定前のローカル確認

macOS arm64、Node 26.13.0、pnpm 12.23.0で実施した。通常試験には型、生成物、依存境界の確認を含む。実PG・実Presidio・梱包の統合後の結果は上記のmain CIを参照した。

- `pnpm install --offline --frozen-lockfile --ignore-scripts`、`pnpm run build` 後、上表の `AK_SEED` と `AK_RUNS` で `pnpm run test` を実行。各955件合格、失敗・取消・省略は各0件。
- `node docs/plan/v2-22/check.mjs`、`node docs/history/check.mjs` と凍結パックの `shasum -a 256 -c MANIFEST.sha256`（29件）が成功。
- `python3 -B docs/plan/rel-13/review-scope.py --r06` で `c65c351` までの976パスを再集計し、[保存したSHA-256](REL-13-R06.md)と一致。`ab926d7..7dec486` の非マージ102件に共著欄は0件。Gitの著者から実装モデルを推定しない。

## ADR-073採択前の独立レビューと再判定の条件

1. **POと受付担当**　窓口の指定・掲載と非公開での受領を確認する。公開担当者はスコープの権限を確認する。報告本文、受信内容、資格情報は公開記録に残さない。
2. **既存指摘の判断**　[R-01〜05・07](REL-13-review.md)、[R-08・09](REL-13-audit-fixes.md)、[R-10〜14](REL-13-follow-up.md)、[R-15・16](REL-13-list-finish.md)は各再確認範囲で解消。2026-12-22 JST、POは[REL-12 R-06（P2）の方針C](REL-13-R06.md)を採択した。過去の実装モデルを特定できない区間を既知の制限として受容し、追加の履歴復元を終了する。R-06の個別判断は完了した。公開判定はNO-GOを維持する。
3. **開発・検証担当**　[旧候補用ノート](../release-notes/0.1.0-23a07c3.md)の詳細監査の制限は `23a07c3` 時点の記録として保存する。`06e553f` の資料にもR-06の制限を引き継ぎ、修正後の挙動、Presidioの初回失敗、[R-01の比較条件](REL-12-review-fixes.md)（詳細とPATCHでCASL基準のSQLが各4文多い）、未検証範囲を反映する。[固定したcommit・tree・lock、環境と梱包](REL-14-candidate.md)を基準にし、別コミットを選ぶ場合は再固定して検証する。
4. **独立レビュー担当とPO**　[DOC-16](DOC-16-independent-review-plan.md)と[指示書](../review/v0.1-independent-review.md)に従い、固定した `06e553f` 全体の[レビュー結果と限界](REL-14-review.md)を再判定に反映した。P0・P1は同じ担当の再確認とPOの解消確認、新たなP2は各件のPO判断を残す。
5. **公開判定と承認**　既知の必須条件違反が残ればNO-GO、違反がなくても証跡不足・省略・候補不一致があればINCOMPLETE。全項目を満たした場合だけGOを提案する。POがコミット、13件の対象名、版、ハッシュ、宛先、公開範囲、配布タグ、GitタグとGitHub Releaseの対象を明示承認した後に、[公開直前の再照合](../plan/rel-07/publication.md)を行う。

今回、窓口の開設・報告送信、npmへのログイン・予約・公開、Gitタグ作成、GitHub Release作成は行っていない。性能追求の保留、旧Week 6の判定、実ホスト観測・切替の個別判断を維持する。
