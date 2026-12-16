# ADR-044 | 第二fixture（Workspace/Project）のstrict/1での表現と、membershipの剥奪のホストコマンド

- Status: accepted（DOC-02、2026-12-16 PO決定）。起案: I1-08b、2026-12-05。project roleの表現は2026-12-05 PO決定
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 05 §2（既存業務ホスト/参照ホスト）、ADR-033（範囲と非目標、AND合成）、ADR-016（epoch）、ADR-041（receiptとoutbox）、ADR-042（PAP）、ADR-043（監査event）、12 INV-11・INV-13・INV-15、受入I01〜I08・I10

## Context

05 §2は、既存業務ホストのWorkspace/Projectモデルを、Ticketとは別のfixtureに加えるとする。参照操作は次の4つである。

- `GET /projects/:id`（tenant membership、project role・visibility）
- `GET /projects`（tenant filterとpolicy plan）
- `PATCH /projects/:id`（field allow-list、expected version）
- revoke membership（管理専用のhost command。epoch bump、監査、旧cursor・応答の無効化）

strict/1の条件は`eq`・`in`・`eqPrincipalId`だけで、resourceの属性と固定値・主体のIDを比べる。projectごとのmember一覧（主体とprojectの関係）は表せない。ADR-033は、関係グラフ（ReBAC）を非目標とし、外部の認可はAND合成にする。

## Decision（提案）

### 1. fixtureの模型（PO決定、2026-12-05）

- **workspace = tenant。** workspaceのmembershipとrole（`member`・`maintainer`・`guest`、service主体の`reporter`）は、ホストのdirectoryである（ADR-032）。
- **Project = 行。** 属性は次の4つ。
  - `leadId`（string）: projectの責任者。`eqPrincipalId`で主体と比べる。これがproject roleの表現である。
  - `visibility`（`workspace` / `private`）。
  - `archived`（boolean）。
  - `status`（`planned` / `active` / `done`）。
- **fieldは`id`・`name`・`status`・`visibility`・`description`。** 更新できるのは`name`・`status`・`description`だけ。`leadId`・`visibility`・`archived`・tenantは一般の更新で変えない（I05）。
- **policy（`project-policy`）:**
  - workspace公開の閲覧（member・maintainer。descriptionなし）。
  - leadの閲覧と更新（descriptionを含む）。
  - maintainerの全閲覧と、name・statusの更新。
  - reporterの閲覧（公開でactiveの物だけ）。
  - archivedの更新はmandatory deny。
- **projectごとのmember一覧は、AccessKitのpolicyに入れない。** それを持つホストは自分の認可として残し、I1-08cのshadow比較でAccessKitの判定とAND合成する（ORにしない）。
- **`lead_id`はNOT NULL:**
  - strict/1では、候補ruleが参照する属性の欠落はエラーになる（`INVALID_INPUT`、F09。非一致にはならない）。
  - lead grantはmemberの全員に候補なので、leadのないprojectは全員にエラーになる。
  - 「leadなし」を表すには、ホストが別の値（例: 専用の主体ID）を使う。

### 2. ホストの型ごとの部品

- 表`projects`の規則は`tickets`と同じ。triggerで、一度だけ挿入、削除なし、鍵の変更なし、versionは進むだけ。
- 行の対応付け、store、更新のtransactionは、型の定義（`defineRowType`）から作る。ADR-040・ADR-041の手順は型に依らず同じで、receiptのresource typeは型の物である。
- **読取りprofileは型ごと（PAPのsource）:**
  - tenantは、resource typeごとに1つのprofileを持つ。同じ型の2つ目は、sourceを開くときに拒否する。
  - 有効化の前に、そのtenantのすべてのprofileが対象のrevisionに対してcompileできることを確かめる。
- **catalogは配置ごと:** 第二fixtureは自分のcatalog（`workspace-project`）を使う。参照ホストのcatalogの公開・版の管理（I1-06の引継ぎ#3）は、今は要らない。

### 3. membershipの剥奪（ホストコマンド）

`openMembershipAdmin(path).revoke({ tenantId, principalId, targetId, operationId })`を使う。HTTPのrouteではなく、ホストの管理機能から呼ぶ。1つの`BEGIN IMMEDIATE`のtransactionで、次の順に行う。

1. **同じoperationか:** 実行者の同じoperation IDのreceiptがあれば、次のどちらか。fingerprintは目的・tenant・対象から作る。
   - 同じ内容なら`duplicate`。
   - 違う内容なら`operation_conflict`。
2. **実行者:** 有効で、tenantの有効なmemberであり、ホストの権限`membership.revoke`を持つこと（違えば`denied`）。
   - 権限はPAPの権限と同じ表に置く。tenantのpolicyでは与えない（S18）。
3. **対象:** 次の順に確かめる。
   - 実行者自身なら`invalid`。
   - tenantにmembershipがなければ`not_found`。
   - 有効でなければ`not_active`（何も書かない）。
4. **無効化:** membershipを無効にする。triggerが、同じ文で対象の主体epochを進める。
   - 対象の旧い判定・cursor・準備中の応答は、すべて古くなる。
   - 他の主体のepochは動かない（I10）。
5. **eventとreceiptを書いてCOMMIT。**
   - event: type `membership.revoke`、scopeは`Membership`と対象の不透明ID。decisionは`authority: "host"`と`permission: "membership.revoke"`、actionは`update`、変えたfieldは`active`。
   - receipt: versionは、変更後の対象の主体epoch。

## Alternatives

- **関係を属性にする（ホストが主体ごとに`viewerRole`を解決し、一覧のSQLに主体のEXISTSを加える）:**
  - snapshotの契約（resourceの属性が主体に依存する）とplan-sqlを広げる。
  - POはstrict/1の範囲を選んだ。需要があれば、ADRで意味論と試験を決めてから行う。
- **projectのmember一覧をOpenFGA等で持つ:** ADR-033の領域の分担のとおり、ホストがAND合成する。I1-08cの代役で試す。
- **剥奪をHTTPのrouteにする:** 05 §2は「管理専用host command」とする。外部に経路を開かず、ホストの管理機能から呼ぶ。
- **剥奪でroleも消す:** membershipが無効なら判定は`INACTIVE`になる。roleを残しておけば、再有効化のときに元に戻せる。消すかどうかは、ホストの運用で決める。

## Security invariants

- INV-11: 剥奪は同じ文でepochを進める。旧cursorは拒否され、準備中の応答は最終確認で止まる。
- INV-13: Projectの一般の更新は、catalogの書込みfieldのうち判定が許した物だけを変える。
- INV-15: 剥奪の変更・event・receiptは1つのcommitで書く。
- S18: 剥奪の権限はホストの表にあり、policyでは与えられない。

## Compatibility

- 表`projects`を加え、`pap_permissions`の値に`membership.revoke`を加える（新しいDBで作る）。
- Ticketのfixture・route・応答は変わらない。既存の試験は、変更なしでpassする。
- `openPolicySource`の`profiles`は、tenantごとに文字列か配列を受ける。文字列は今までと同じで、`protections`はtenantの唯一のprofileを返す。

## Verification evidence

I1-08b（[記録](../measurements/I1-08b-workspace-project-fixture.md)）。Projectの認可ケースW01〜W22、実loopback HTTPと実SQLiteでのI01〜I08・I10、剥奪の試験、欠陥注入。

## Rollback

第二fixtureの部品（`projects.mjs`・`membership.mjs`・fixture）は、Ticketの経路から使っていない。外せば元に戻る。
