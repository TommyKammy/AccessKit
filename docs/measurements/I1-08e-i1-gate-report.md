# I1-08e | I1のGateの報告

- 実施日: 2026-12-06 JST
- ブランチ: `i1/08e-gate-report`（main `52a7edf`の上）
- 受入: 08 §4のI1（I01〜I08・I10、実DBで更新/失効/paging/outbox。I09が未実施ならmockと区別してConditional Go）。08 §2のDB一覧とepoch粒度
- 関係: I1-08の分割（[I1-08a](I1-08a-host-resource-types.md) §1）の5つ目、ADR-047（proposed）。引継ぎ: I1-02 #4（一覧のN+1）、I1-08c #2（比較の報告）、I1-08d #1
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite 3.54.1）、pnpm 12.23.0、TypeScript 6.0.3
- 追記（I1-09、2026-12-06）: I09を実施した。判定の更新（提案: Go）は[I1-09の記録](I1-09-retraced-real.md) §9。以下は2026-12-06のI1-08eの時点の報告である
- 追記（DOC-02、2026-12-16）: POがI1のGateを**Go**と確定した（[DOC-02の記録](DOC-02-adr-review.md) §11）

## 1. 判定: Conditional Go

I01〜I08・I10を、実SQLiteと実loopback HTTPの参照ホストで満たす。08 §2のDB一覧（p95 100 ms以下）とepoch粒度（無関係な主体の`STALE_CONTEXT`率0）も満たす。

I09（Retracedとの実結合、I1-09）は未実施である。監査の配送は、mockの契約（I1-07）までで確かめた。そのため、08 §4により**Conditional Go**とする。

- これは、参照ホストでAccessKitを使えるという判断である。**既存業務ホストの認可を置き換える許可ではない**（08 §4、05 §2）。
- Goにする条件: I1-09でI09を満たす（digestを固定したRetraced、実配送、閲覧scope、受信側の重複の扱いの実測）。

| 受入 | 判定 | 主な証拠 |
|---|---|---|
| I01 実DBでtenant分離 | 満たす | I1-01（`tenant.test.mjs`）: tenantごとのsnapshotとpolicy、tenantをまたいで同じID、別tenantの行は存在しないIDと同じ404、DBの規則。I1-08b（Project）: 別workspaceの同じIDは読めず、そこにしかないIDも同じ404 |
| I02 一覧とLIMIT/count | 満たす | I1-02: planのSQLと`authorize`の一致（性質試験）、不一致はページ全体の503。I1-08b: 5つの主体で、一覧のIDが単体GETで200のIDと同じ。I1-08c: 既存ホストの条件もLIMITの前に置き、片方だけが許す行はページの場所を取らない。10万行の計測でも同じ経路（§3） |
| I03 更新対失効の競合 | 満たす | I1-04: 書込みロックの下での再確認。判定とtransactionの間の失効は、何もcommitしない。I1-08b（Project）も同じ。I1-08c: 既存ホストの判定もtransactionで合成 |
| I04 cursor scope | 満たす | I1-03: cursorを主体・filter・plan・epoch・期限に束縛（別の主体・filter・epoch・期限で400）。I1-08b: 剥奪された主体の旧cursorは400。§4: 権限が変わった主体の旧cursorは毎回400 |
| I05 write禁止field | 満たす | I1-04: tenant・owner・restricted・versionは一般の更新で変えられない。I1-08b: lead・visibility・archived・tenantも同じ |
| I06 audit event | 満たす（mockまで） | I1-05: 変更・receipt・eventを同じtransactionでcommit、eventに値なし、scopeは作成時に固定。I1-07: 配送の前にscopeとevent IDを照合、mockの契約試験。I1-08b: membershipの剥奪のevent。実配送はI09 |
| I07 commit応答喪失と再送 | 満たす | I1-05: 同じoperationの同じ内容はreceiptから答え、違う内容は409。I1-08b・I1-08c: Projectでも同じ（再送の項目は既存ホストの判定とも合成） |
| I08 policy有効化 | 満たす | I1-06: 権限のある公開、不変のrevision、CASの有効化とepochの前進、eventとreceipt。I1-08b: Projectのpolicyを、PAPで公開・有効化してから使う |
| I09 Retraced実結合 | **未実施** | I1-09。I1-07のmockの契約（swaggerとドキュメントに基づく）とは区別する |
| I10 epoch粒度 | 満たす | I1-03（cursor）・I1-04（変更20回）・I1-08b（剥奪）・I1-08c（既存ホストのmember）。§4: 変更200回で、無関係な主体の率0（2つのfixture） |
| 08 §2 DB一覧 | 満たす | §3: 10万行、100件のページ、8つのscenario、独立3 run。最も遅いp95は12.55 ms |
| 05 §2 shadow比較 | 満たす（代役） | I1-08c: AND合成、ORしない、差異の記録。§5: 10万行で比較の報告、各側の一覧の形と行の判定が一致。実際の既存ホストの認可は、導入の前に棚卸しする |

## 2. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/bench/list.mjs`（新規）、`pnpm run bench:list` | 10万行の一覧の計測（§3）。独立3 run、warm-up 100回と1000回の計測、p95を100 msと比べる。`--raw`でraw samplesを保存する |
| `examples/reference-host/bench/compare.mjs`（新規） | 10万行のProjectで比較の報告（§5）。一覧の形と行の判定が違えば失敗 |
| `examples/reference-host/test/i1-gate.test.mjs`（新規、2件） | epoch粒度の率（§4） |
| `src/db.mjs` | index`tickets_owner (tenant_id, owner_id, id)`・`projects_lead (tenant_id, lead_id, id)`（§3.3） |
| ルートの`package.json` | `bench:list` |
| `docs/measurements/I1-08e-list-bench-raw.json`（新規） | §3の3 runのraw samples（ms、8 scenario×1000×3） |
| ADR | ADR-047（proposed）を追加。READMEを更新した |

製品パッケージは変えていない。CIは変えていない（`bench:list`は1 runに数分かかるため、PRごとには実行しない）。

## 3. 10万行の一覧（08 §2 DB一覧）

### 3.1 条件

- **データ（固定のseed）:**
  - tickets: org-aに100,000行、org-bに10,000行。ownerは100人のemployeeから。restrictedは5%。statusはopen・resolved・closed、priorityは1〜4。
  - projects: ws-aに100,000行、ws-bに10,000行。leadは100人のmemberから。visibilityはworkspace 80%、archivedは10%。projectごとのmember 3,046件（guestのviewer約1%、1人のmemberのeditor約2%）。
- **経路:** 実loopback HTTPの参照ホスト。Projectは既存ホストの認可をAND合成する（ADR-045）。cursorでページを順にたどり、最後まで行けば最初から。100件のページ。応答の本文の終わりまでを1件とする。
- **回数:** 独立3 run（別process）。各scenarioでwarm-up 100回の後に1000回を測る。全ての応答が200で、100件以下であること（違えばrunの失敗）。

### 3.2 結果（`pnpm run bench:list --raw docs/measurements/I1-08e-list-bench-raw.json`）

`bench:list: ok (3 runs)`、failures 0。DBの作成は、1 runあたりtickets約0.6秒、projects約0.6秒（計測に含めない）。

| scenario | 一覧 | p95（run 1 / 2 / 3、ms） | p99の最大（ms） | 最大（ms） | 1000回のページの最後まで到達した回数 |
|---|---|---|---|---|---|
| `ticket.agent` | restricted以外の全部（約95%） | 10.213 / 10.131 / 10.315 | 11.617 | 16.100 | 1 |
| `ticket.agent.status` | agentのfilter`status=open`（約32%） | 10.370 / 10.377 / 10.410 | 11.934 | 14.110 | 3 |
| `ticket.employee` | 自分の行だけ（約1%） | 10.569 / 10.713 / 10.588 | 12.100 | 13.385 | 100 |
| `ticket.auditor` | resolved・closedでpriority 1（約16%） | 10.527 / 10.631 / 10.491 | 12.126 | 13.448 | 6 |
| `ticket.l1` | serviceのopen（約32%） | 10.313 / 10.356 / 10.284 | 11.393 | 14.896 | 3 |
| `project.maintainer` | 全部、既存ホストも全部 | 12.438 / 12.368 / 12.290 | 14.512 | 16.048 | 1 |
| `project.member` | workspace公開かlead、AND 既存ホスト（公開かprojectのmember） | 12.421 / 12.550 / 12.465 | 14.642 | 17.260 | 1 |
| `project.guest` | leadの行（なし）AND 既存ホスト: 空の一覧 | 0.524 / 0.553 / 0.535 | 0.697 | 3.088 | 1000 |

全scenario・全runで、p95は予算（100 ms）の内である。最も遅いp95は12.55 ms（`project.member`）。

### 3.3 query plan と index

| scenario | 最初のページのquery plan |
|---|---|
| Ticketのagent・auditor・L1、filter付き | 主キー（`tenant_id=?`）をIDの順に |
| `ticket.employee` | `tickets_owner (tenant_id=? AND owner_id=?)` |
| `project.maintainer`・`project.member` | 主キー。memberは、既存ホストの条件が`project_members`の主キーの相関副問合せ |
| `project.guest` | `projects_lead (tenant_id=? AND lead_id=?)`と`project_members`の主キー |

**indexを加えた理由（ADR-047 §2）:** 試しの計測（1 run、warm-up 10回、100回。indexなし）では、次のとおりだった。

| scenario | indexなしのp95 | indexありのp95（同じ試し） |
|---|---|---|
| `ticket.employee` | 18.0 ms | 10.6 ms |
| `project.guest` | 63.7 ms | 0.5 ms |

indexがないと、1人の疎な一覧や空の一覧は、ページごとにtenantの行をIDの順に走査する。規則が主体と比べる属性（`eqPrincipalId`）にindexを置いた。密な一覧のp95は変わらなかった（例: `ticket.agent` 10.7→10.4 ms）。

### 3.4 一覧のN+1（I1-02 #4）

1ページ（100行）で、planのIDの問合せ1回と、行のlookup 300回（各行の単体の経路でloadと最終確認の2回、ページの確認で1回）。I1-02の見込み（limit 100で最大300回）どおりである。

- 300回のlookupを含めて、p95は約10〜12.5 ms（§3.2）。
- **今は変えない。** 行ごとのlookupは、各行を単体の読取りと同じ経路で確かめる（I02、ADR-038）ための物で、予算の内である。PostgreSQLのadapter（I3-01）では、ネットワークの往復が増えるので、まとめて読む形を計測して決める。

## 4. epoch粒度の率（08 §2、I10）

`test/i1-gate.test.mjs`。同一tenantで、1人の主体の権限を3操作に1回変える。他の主体は、単体の読取りと一覧のページ（limit 20、cursorを持ち続ける）を交互に行う。600操作（変更200回、無関係な主体の操作400回）。

| fixture | 変更 | 無関係な主体 | 結果 |
|---|---|---|---|
| Ticket | `u-churn`のroleをemployee⇄agent（directory） | agent・employee・auditor・L1 service | 無関係な主体: stale retry 0、cursorの拒否0、配送されない応答0（率0/400）。<br>・変更された主体: 200回とも、次の読取りが新しいsnapshotで決め直され（stale retry）、古いcursorは400 |
| Project（既存ホストの認可あり） | `u-churn`のprojectのmemberを追加⇄削除（`project_members`） | maintainer・member・lead | 同じ（率0/400、変更された主体は200回とも） |

## 5. 比較の報告（05 §2、ADR-045 §4、I1-08c #2）

`node examples/reference-host/bench/compare.mjs`（`compare: ok`）。合成のProject 100,000行（§3と同じ分布、固定のseed。projectのmember 2,944件）。件数だけ（IDと値は含まない）。

| 主体 | action | 両方 | AccessKitだけ | 既存ホストだけ | 一覧の形と行の判定（AccessKit / 既存ホスト） |
|---|---|---|---|---|---|
| maintainer | read | 100,000 | 0 | 0 | 一致 / 一致 |
| maintainer | update | 90,077 | 0 | 0 | — |
| member（lead、2%のeditor） | read | 80,049 | 198 | 359 | 一致 / 一致 |
| member（lead、2%のeditor） | update | 18 | 889 | 1,766 | — |
| member | read | 80,046 | 170 | 0 | 一致 / 一致 |
| member | update | 0 | 858 | 0 | — |
| guest（1%のviewer） | read | 0 | 0 | 955 | 一致 / 一致 |
| guest | update | 0 | 0 | 0 | — |
| reporter service | read | 26,625 | 0 | 53,421 | 一致 / 一致 |
| reporter service | update | 0 | 0 | 0 | — |
| 無効なmember | read・update | 0 | 0 | 0 | 一致 / 一致 |

- 差異は、代役の規則がproject policyとわざと違う所（I1-08c §2）に現れる。例: reporterは、既存ホストではworkspace公開の全部を、AccessKitではactiveだけを読める。leadは、privateのprojectを、AccessKitでは読めるが、projectのmemberでなければ既存ホストでは読めない。
- 要求の経路はAND合成なので、片方だけが許す行は返らない（§3の一覧も、両方が許す行だけ）。
- maintainerのupdateで、両者が拒否する9,923行はarchived（AccessKitは`MANDATORY_DENY`、既存ホストは`deny`）。
- 1主体・1 actionの報告は、10万行で約0.5〜1.9秒。運用者の道具で、要求の経路ではない。

## 6. 検証

| コマンド | 結果 |
|---|---|
| `pnpm run bench:list --raw docs/measurements/I1-08e-list-bench-raw.json` | `bench:list: ok (3 runs)`、failures 0（§3） |
| `node examples/reference-host/bench/compare.mjs` | `compare: ok`（§5） |
| `node --test examples/reference-host/test/i1-gate.test.mjs` | 2 tests / pass 2 |
| `node --test examples/reference-host/test/` | 148 tests / pass 148（I1-08dの146件に、§4の2件を加えた） |
| `pnpm test`（typecheck、check:generated、check:boundariesを含む） | 407 tests / pass 407 / fail 0 |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | ok |

`pnpm run package:check`と`pnpm run bench`は実行していない。製品パッケージは変えていないため。計測（§3）は、他の試験を同時に実行しない状態で行った。

## 7. 欠陥注入

ソースの1か所ずつを壊し、`test/i1-gate.test.mjs`を実行した（`--test-force-exit`、実行後に元に戻した）。

| 壊した箇所 | 結果 |
|---|---|
| roleの変更で、tenantのpolicy epochも進める（粒度が粗い） | fail 1 |
| projectのmemberの追加で、全主体のepochを進める（粒度が粗い） | fail 1 |
| projectのmemberの追加で、epochを進めない | fail 1 |
| cursorがepochを見ない | fail 2 |

## 8. I1の後に残る事項

| # | 事項 | 反映先 |
|---|---|---|
| 1 | I09: Retracedとの実結合（digestを固定したコンテナ、実配送、閲覧scope、`fields.eventId`での受信側の重複処理）。未知の結果の照合（I1-07 #2） | I1-09（GoへのGate） |
| 2 | dead letterの再投入の経路とその監査（ADR-046 §3） | I1-09の後（POの判断） |
| 3 | PostgreSQL・Kyselyのadapter。一覧のN+1（§3.4）、cursorの共有store、receiptの一意性、有効化のCAS、outboxの取得とlease | I3-01 |
| 4 | 実際の既存ホストの認可の棚卸しと、代役の規則との置き換え（05 §2） | 導入の前（このリポジトリの外、POの判断） |
| 5 | ルーティングの前の拒否のログと指標（I1-08d #3）、指標の閾値と通知（I1-08d #4） | 必要になってから、ホストの監視基盤 |
| 6 | 疎な条件の一覧（主体と比べない属性の、疎な値やfilter）。indexがなければtenantを走査する（10万行の空の一覧で約64 ms） | 型を加えるホストがindexを決める（ADR-047 §2） |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 9. 依存差分

なし（lockfileの差分もない）。

## 10. 安全上の残余リスク・未検証

- **I09は未実施:** 監査の配送は、mockの契約までである。実際のRetracedの検証・応答・重複の扱いは違い得る。そのためConditional Go。
- **計測は1台の開発機:** 08 §2どおり、他の環境の予算ではない。CPU・負荷・温度は記録していない（OS・arch・Nodeの版だけ）。PRごとのCIでは実行しない。
- **計測は単一process・直列:** 1つのクライアントが順に要求する。同時の要求、書込みとの競合の下での一覧の時間は測っていない。
- **代役の既存ホスト:** 比較の報告と計測のProjectは、既存ホストの代役（I1-08c）による。実際の既存ホストの条件のSQLの形で、時間と一致は変わり得る。
- **合成データ:** 値の分布は合成で、実際の偏り（特定のownerに集中する等）は再現していない。
- **SQLiteだけ:** PostgreSQLは対応を宣言する前に別に検証する（08 §1、I3-01）。
- **ADR-047はproposed:** 採否はPOが決める。Conditional Goの判定もPOが確定する。
