# I1-08b | 第二fixture（既存業務ホスト相当のWorkspace/Project）とmembershipの剥奪

- 実施日: 2026-12-05 JST
- ブランチ: `i1/08b-project-fixture`（main `8b7799c`の上）
- 受入: Projectで、I01〜I08・I10（I09はI1-09）。05 §2の表の4つの操作
- 関係:
  - I1-08の分割（[I1-08a](I1-08a-host-resource-types.md) §1）の2つ目。
  - ADR-044（proposed）。
  - 引継ぎ: I1-08a #1〜#3、I1-06 #3・#5、I1-03 #4、I1-04 #5。
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite 3.54.1）、pnpm 12.23.0、TypeScript 6.0.3

## 1. PO決定（2026-12-05）

strict/1の条件は`eq`・`in`・`eqPrincipalId`だけである。projectごとのmember一覧（主体とprojectの関係）は表せない。

POは、project roleを**strict/1の範囲で表す**ことを選んだ（「主体ごとに関係を属性に解決する」案は採らない）。

- workspace = tenant。
- project role = `leadId`の`eqPrincipalId`と、workspaceのrole。
- visibility・archivedは、固定値との比較。
- projectごとのmember一覧はAccessKitのpolicyに入れない。I1-08cで、ホストの認可とAND合成する。

## 2. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/fixtures/workspace-project/`（新規） | 第二fixture。<br>・`catalog.json`（`workspace-project`、型`Project`）。<br>・`policy.json`（`project-policy`、tenant `ws-a`）。<br>・`authorization-cases.json`（W01〜W22。形は凍結fixtureと同じ）。 |
| `examples/reference-host/config/project-read.profile.json`（新規） | Projectの読取りprofile |
| `src/projects.mjs`（新規） | Projectの型。<br>・行の対応付け、書込み可能な列（name・status・description）、業務規則（statusとvisibilityの値、nameは1〜120文字・制御文字なし、descriptionは2,000文字まで・改行以外の制御文字なし）。<br>・store、更新の接続、descriptor（`/v1/projects`。filterはstatus・visibility） |
| `src/membership.mjs`（新規） | membershipの剥奪のホストコマンド（§3.3） |
| `src/snapshot.mjs` | 行の型の定義`defineRowType`（表・属性・field → select、planの対応、`resourceOf`、`fieldSourceOf`）。Ticketはその1つ。exportの名前と挙動は変えない |
| `src/db.mjs` | 表`projects`とtrigger（一度だけ挿入、削除なし、鍵の変更なし、versionは進むだけ）。`lead_id`はNOT NULL（§3.1）。`pap_permissions`の値に`membership.revoke`。`createDatabase`の`projects`。型ごとのstore `openRowStore`（`openTicketStore`はそのTicket版） |
| `src/write.mjs` | 更新のtransactionを型に依らない`openRowWriter`にした（表・書込み可能な列・業務規則は型から。receiptのresource typeは型の物）。`openTicketWriter`はそのTicket版で、挙動は同じ |
| `src/pap.mjs` | 読取りprofileをtenantの型ごとにした（`profiles`はtenantごとに文字列か配列。同じ型の2つ目は拒否）。<br>・`protectionsOf(type)`を加えた。`protections`は、tenantの唯一のprofileを返す（今までの使い方は同じ）。<br>・有効化の前に、tenantの全profileをcompileする |
| `test/project.test.mjs`（新規、9件） | §4 |
| ADR | ADR-044（proposed）を追加。READMEを更新した |

- ホスト（`host.mjs`）は変えていない。I1-08aのdescriptorで、Projectのrouteは増やせた。
- receipt・`GET /v1/operations/:id`・filterの処理は、型に依らない。
- 製品パッケージ（core・provider-casl・protector-json・enforcement・audit）は変えていない。
- **リファクタリングの範囲:**
  - snapshot・db・writeの汎用化は、第二の型を加えるのに要る最小限である。
  - Ticketの名前と挙動は残した。既存の118件は、変更なしでpassする。

## 3. 仕様

### 3.1 fixture

| role | 読める物 | 更新 |
|---|---|---|
| `member` | workspace公開の物（descriptionなし）。leadなら全field | leadなら、name・status・description |
| `maintainer` | 全project・全field | 全projectのname・status。leadならdescriptionも |
| `guest` | leadの物だけ（全field） | なし |
| `reporter`（service） | workspace公開でactiveの物（id・name・status） | なし |

- archivedのprojectの更新は、mandatory denyである（maintainerにも優先）。読取りは妨げない。
- `lead_id`はNOT NULLにした。
  - strict/1では、候補ruleが参照する属性の欠落はエラーになる（`INVALID_INPUT`。凍結ケースF09、ここではW20）。
  - lead grantはmember・maintainer・guestの全員に候補なので、leadのないprojectは全員にエラーになる。
  - 表のNOT NULLで、その状態を作らない。

### 3.2 PAPでの公開・有効化（I1-06の引継ぎ#5）

- DBは、どのworkspaceにも有効なpolicyがない状態で作る。
- ホストの権限を持つ管理者が、`POST /v1/policies`で`policy.json`の文字列を公開し、`PUT /v1/policies/active`で有効化する。
- それまでは、Projectのどの要求も`no_policy`の404である。

### 3.3 membershipの剥奪（05 §2「管理専用host command」）

`openMembershipAdmin(path).revoke({ tenantId, principalId, targetId, operationId })`を、1つの`BEGIN IMMEDIATE`のtransactionで行う。

1. **receipt:** 実行者の同じoperation IDのreceiptがあれば、同じ内容は`duplicate`、違う内容は`operation_conflict`。
2. **実行者:** 有効で、tenantの有効なmemberであり、ホストの権限`membership.revoke`を持つこと（違えば`denied`。権限はtenantのpolicyでは与えない）。
3. **対象:** 次の順に確かめる。
   - 実行者自身なら`invalid`。
   - そのtenantにmembershipがなければ`not_found`。
   - 有効でなければ`not_active`（何も書かない）。
4. **無効化:** membershipを無効にする。triggerが、同じ文で対象の主体epochを進める。
5. **eventとreceipt、COMMIT:**
   - event: type `membership.revoke`、scopeは`Membership`と対象の不透明ID。decisionはホストの権限、actionは`update`、変えたfieldは`active`。
   - receipt: versionは、変更後の対象の主体epoch。

HTTPのrouteは作っていない。ホストの管理機能から呼ぶ。

## 4. 検証

| コマンド | 結果 |
|---|---|
| `node --test examples/reference-host/test/`（汎用化の後、`project.test.mjs`を加える前） | 118 tests / pass 118 |
| `node --test examples/reference-host/test/` | 127 tests / pass 127 |
| `pnpm test`（typecheck、check:generated、check:boundariesを含む） | 386 tests / pass 386 / fail 0（I1-08aの377件に、§4の9件を加えた） |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | ok |

`pnpm run package:check`と`pnpm run bench`は実行していない。製品パッケージは変えていないため。

| 試験（`test/project.test.mjs`） | 受入 | 内容 |
|---|---|---|
| 認可ケースW01〜W22 | — | `compilePolicy`とCASLの`authorize`で、outcome・reasonCode・fieldの集合が期待どおり |
| PAPで公開・有効化 | I08 | 有効化の前は`no_policy`の404。<br>・workspaceのrole（maintainer）は公開できない。<br>・公開だけでは何も変わらない。<br>・有効化の後に読める（ETag `"1"`）。<br>・`policy.publish`・`policy.activate`のeventが、監査portの検査を通る |
| roleとvisibilityでの読取り | I01 | 10通りの主体とprojectで、本文のキーが判定のfieldと一致する（memberにdescriptionなし、private・guest・reporterの404、archivedの読取り）。<br>・別workspaceの同じIDは読まない。<br>・別workspaceにだけあるIDは、存在しないIDと同じ404。<br>・policyのないws-bの主体は、自分の行も読めない |
| 一覧 | I02、I04 | 5つの主体それぞれで、全ページ（limit 2）のIDが、単体GETで200のIDと同じ順・同じ集合。ページに件数などのキーはない。<br>・filter: status、visibility、両方。reporterにvisibilityのfilterは400（`filter_not_disclosed`）。型にないfilterは400。<br>・cursorは別の主体・別のfilterで400 |
| 更新 | I05、I06、I07 | `leadId`・`visibility`・`archived`・`tenantId`・`id`の変更は400。<br>・leadでないmaintainerのdescriptionは400。leadでないmemberは404。archivedは404。業務規則の違反は400で、versionは変わらない。<br>・leadの更新は200（receiptは`project.update`・`Project`・`2`、ETag `"2"`）。lead・visibility・archived・nameは変わらない。<br>・eventは1件で、監査portの検査を通り、変更の値を含まない。<br>・同じ要求の再送はreceiptから答え、違う内容は409。eventは増えない。ws-bの同じIDの行は変わらない |
| 更新と剥奪の競合 | I03 | 判定の後、transactionの前に剥奪をcommitする（descriptorのwriterを包む）。<br>・transactionは`stale`で、新しいsnapshotでの判定は`INACTIVE`で、404になる。<br>・行は変わらない |
| 剥奪 | 05 §2、I10 | 実行者の権限（maintainerは`denied`）、自分自身は`invalid`、他workspaceのmemberは`not_found`。<br>・剥奪はcommitし、receiptとeventを書く（eventは監査portの検査を通り、outboxの最後の行と同じ）。<br>・同じoperationの再送は`duplicate`、別の対象は`operation_conflict`、2回目は`not_active`。<br>・対象のepochは進み、membershipは無効。無関係な主体のepochは変わらない（I10）。<br>・対象の旧cursorは400（`cursor_refused`。理由は`plan`: 新しい主体はもう有効なmemberでないのでplanがない）。単体GETと自分のreceiptは404。<br>・無関係な主体の旧cursorは、続けて使える（I10） |
| 準備中の応答と剥奪 | 05 §2 | 単体GETのloadの後、最終確認の前に剥奪をcommitする（descriptorのstoreを包む）。<br>・最終確認が`stale`、新しいsnapshotで`INACTIVE`、404で応答は出ない。<br>・再有効化の後は、同じ読取りが200 |
| 型と読取りprofile | — | `projects`のtrigger（再挿入、削除、鍵の変更、versionを進めない変更、lead_idのNULLを拒否）。<br>・`pap_permissions`の未知の権限はCHECKで拒否。<br>・select listなしの行はホストのエラー。<br>・型ごとのprofile（Projectはあり、Ticketはなし）。同じ型の2つ目のprofileは、sourceを開くときに拒否 |

## 5. 欠陥注入

ソースの1か所ずつを壊し、`test/project.test.mjs`と`test/resources.test.mjs`を実行した（実行後に元に戻した）。

| 壊した箇所 | 結果 |
|---|---|
| 剥奪で、実行者の権限を確かめない | fail 1 |
| 剥奪で、実行者自身を許す | fail 2 |
| 剥奪で、対象のmembershipをtenantで絞らない | fail 1 |
| 剥奪のfingerprintに、対象を含めない | fail 1 |
| PAPの読取りprofileで、型を見ない（tenantの最初の物） | fail 1 |
| visibilityのfilterで、status属性と比べる | fail 1 |
| visibilityのfilterで、開示を確かめるfieldをstatusにする | fail 1 |
| 更新のreceiptのresource typeを`Ticket`に固定する | fail 1 |
| Projectの業務規則で、statusの値を確かめない | fail 1 |
| Projectのfieldで、descriptionにnameの列を対応させる | fail 1 |

## 6. 引継ぎへの対応

| 引継ぎ | 対応 |
|---|---|
| I1-08a #1 Projectの記述・行・更新 | 済み（`projects.mjs`） |
| I1-08a #2 型ごとの読取りprofile | 済み（`protectionsOf`） |
| I1-08a #3 型ごとの表・store・writer | 済み（`defineRowType`、`openRowStore`、`openRowWriter`） |
| I1-06 #3 catalogの公開と版、読取りprofileの版 | **今は不要と判断した。** 第二fixtureは自分のcatalogを持つ配置で、参照ホストのcatalogは変えない。profileはホストのファイルのまま。catalogを同じ配置で変える需要が出たら、ADRで扱う |
| I1-06 #5 第二fixtureのpolicyをPAPで公開・有効化 | 済み（§3.2） |
| I1-03 #4 Projectのfilter・sort | filterはstatus・visibility（どちらも開示の確認つき）。**sortはIDのまま。** 別のsortには、cursorの記録（sortとtie-break）とsortのfieldの開示の確認が要る。需要が出たら、ADR-039の改訂で行う |
| I1-04 #5 一覧の項目にETagがない | **見直した結果、変えない。** 一覧の項目は封印した投影のbytesで、versionを加えるには投影の外の値が要る。一覧から更新するクライアントは、単体GETでversion（ETag）を取る |

## 7. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | shadow比較: 既存の認可の代役（projectごとのmember一覧）と、AccessKitの判定のAND合成。差異の記録 | I1-08c |
| 2 | 剥奪の`denied`・`not_active`、旧cursorの`plan`による拒否を運用指標に出す（今は戻り値とログだけ） | I1-08d |
| 3 | 剥奪の後のroleの扱い（今は残す。再有効化で戻る）と、membershipの再付与のコマンド（今は試験用の`directory.update`） | ホストの管理機能（U1と合わせて） |
| 4 | Projectで10万行の一覧のp95 | I1-08e |

## 8. 依存差分

なし（lockfileの差分もない）。

## 9. 安全上の残余リスク・未検証

- **project roleはleadだけ:** projectのmember・viewerのような複数人の役割は、strict/1のこのfixtureにない。ホストの認可とのAND合成（I1-08c）まで、その権限はAccessKitの判定に現れない。
- **剥奪のcursorの拒否理由:** 対象の旧cursorは`stale`でなく`plan`で拒否される（epochを比べる前に、主体がplanを持たない）。応答（400）は同じである。
- **剥奪の後のsession:** 対象のsessionは消さない。以後の要求は、新しいsnapshot（`INACTIVE`）で拒否される。再有効化すると、同じtokenがまた使える。sessionの失効は、ホストの認証（G1）の範囲である。
- **単一process:** 剥奪と更新の競合は、1つのprocessで、descriptorを包んで順序を作って試した。複数processの競合は確かめていない（SQLiteのロックは同じく働くはず）。
- **ADR-044はproposed:** project roleの表現はPO決定。その他の採否はPOが決める。
