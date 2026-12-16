# ADR-042 | 参照ホストのPAP（policyを不変revisionとして公開し、CASで有効化する。有効化はtenant policy epochを同じ文で進める。権限はホストが持つ）

- Status: accepted（DOC-02、2026-12-16 PO決定）。起案: I1-06、2026-12-05
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 03 §4（公開と失効）、ADR-016（二層のepoch）、ADR-024（digestは保存bytes）、ADR-041（receiptと監査outbox）、ADR-023（allow以外は同じ404）、ADR-012（ホストのcatalog）、06 S18、12 INV-18・INV-05・INV-11・INV-15

## Context

I1-06の受入はI08（policy有効化: 権限・CAS・epoch bump・監査）である。INV-18は、policyを不変revisionで公開し、権限のある公開とCAS有効化だけを受け付けることを求める。03 §4は、ホストの責務として次を挙げる。

- schema validationとsemantic validation
- 権限のあるpublish
- 固定revisionの保存と、canonical contentのdigest計算
- 有効revisionのCAS切替
- 監査
- revisionとdigestの一意な組。同じID/revisionの上書き禁止
- tenant policy epochは、policyの公開で進める（ADR-016）

ADR-024は、公開時とload時に同じ手順でdigestを計算・照合することを、I1-06の実装条件にした。I1-05の引継ぎ（#6）は、公開の操作にもreceiptとeventを同じ形で付けることとした。

I1-05までの参照ホストは、policyをファイルから読み、プロセスの起動時にcompileしていた（`activatePolicy`）。公開・有効化の経路も、その権限もなかった。

## Decision（提案）

### 1. 公開と有効化を分ける

- **公開（publish）:** policyの文書を、不変のrevisionとして保存する。判定は変わらない。
- **有効化（activate）:** 保存したrevisionの1つを、tenantの有効なrevisionにする。判定はここで変わる。

03 §4の「公開」は、この2つを合わせたものと読む。tenant policy epochは有効化で進める（§4）。

### 2. 権限はホストが持つ

- 権限は、ホストの表`pap_permissions`の行である（主体、tenant、`policy.publish`か`policy.activate`）。membershipに属する。
- tenantのpolicyでは与えない。catalogのactionにも入れない。公開したpolicyが、自分の公開・有効化の権限を与えることはできない（S18）。
- 公開と有効化は別の権限である。1人の主体が両方を持つこともできる（職務分離は強制しない。§残余）。
- 主体が有効で、tenantのmembershipも有効なときだけ、権限は効く。
- 確認は2回行う。transactionの前（拒否なら404）と、transactionの中（書込みロックの下）である。前の確認の後に外された権限は、transactionの中で拒否する。
- 権限の変更は、主体のepochを進めない。判定（`authorize`）の入力ではなく、PAPのtransactionが毎回、ロックの下で読むためである（ADR-016: 不要な失効を避ける）。
- 権限のない主体には、どの経路も404を返す（ADR-023）。文書の検査より前に確かめる。そのため、権限のない主体には400（`invalid_policy`）も返さない。

### 3. revision

表`policy_revisions`の列: tenant、policy ID、revision、digest、文書のbytes、catalogのdigest、公開時刻、公開した主体、event ID。

- **文書:** 本文の`document`は、policyのJSONを**文字列**として受ける。そのUTF-8のbytesを、検査・compile・digest・保存の対象にする（ADR-024）。
  - 文字列はwell-formedであること。孤立したsurrogateは、UTF-8にすると置き換わり、保存するbytesが送った文字列と違ってしまうため（400 `bad_request`）。
  - JSONの値として受けると、ホストが再直列化したbytesを保存することになる。監査で読む文書と、クライアントが送った文書が食い違う。
- **検査:** 次をすべて満たす文書だけを保存する（違えば400 `invalid_policy`。何も保存しない）。
  - ADR-024: UTF-8として正しい、BOMなし、重複キーなし。
  - ホストのcatalogに対して、全体がcompileできる（部分的な有効化はしない）。
  - 文書の`tenantId`が、sessionのtenantと同じ。
- **不変:** 一度だけ挿入し、変更も削除もしない（trigger）。`INSERT OR REPLACE`も拒否する。
- **revisionは増えるだけ:** 同じpolicy IDのどの保存済みrevisionより大きいことを求める（違えば409 `revision_conflict`）。同じrevisionの上書きも、古い番号での再公開もできない。アプリとtriggerの両方で確かめる。
  - 番号は文書の中にあり、ホストは採番しない。digestは文書のbytes全体なので、(policy ID, revision)とdigestは1対1になる。
- **catalog:** compileしたcatalogのdigestを、revisionと一緒に保存する。

### 4. 有効化

- tenantの行に、有効なrevisionの参照（policy IDとrevision）を置く。外部キーで、保存したrevisionしか指せない。
- 本文は`{"operationId","expected","target"}`である。`expected`は、クライアントが有効だと考えるrevision（なければ`null`）。`target`は有効にするrevision。どちらも`{"policyId","revision","digest"}`で、digestまで一致することを求める（クライアントが確かめた文書を有効にする）。
- transactionの前に、targetを確かめる。
  - tenantにそのrevisionがあり、digestが一致する（違えば404）。
  - 保存したbytesが、ADR-024の検査とホストのcatalogでのcompileを通る（§5と同じ。違えば400 `invalid_policy`）。
  - tenantの読取りprofileが、そのpolicyに対してcompileできる（違えば400 `invalid_policy`）。今の`protector-json`では、profileのcompileはcatalogにだけ依存する。catalogが同じなら失敗しないので、防御として確かめる（試験していない）。
- transactionの中（`BEGIN IMMEDIATE`）で、次の順に確かめて切り替える。
  1. 同じoperationのreceipt（ADR-041）。
  2. 主体と権限（§2）。
  3. **CAS:** 今の有効なrevisionが`expected`と同じ（違えば409 `policy_conflict`）。
  4. targetが保存されていて、digestとcatalogのdigestが一致する。
  5. 1つのUPDATEで、参照を切り替え、tenant policy epochを1つ進める。WHEREにも今の参照を入れる。
  6. 切り替わったこと、epochがちょうど1つ進んだことを確かめる。
  7. eventとreceiptを書き、COMMIT。
- **epoch:** DBのtriggerは、epochを進めずに参照を変えるUPDATEを拒否する（03 §4「更新と権限失効のversion bumpは同一commit」）。そのため、有効化の前の判定・cursor・応答待ちの本文は、すべて古いepochになる。
  - ticketの更新は、transactionの中で`stale`になる。新しいpolicyで1回判定し直してから確定する。
  - cursorは400 `invalid_cursor`。
  - 応答の最終確認は`stale`（ADR-016、ADR-039、ADR-040）。
- **戻す:** 前のrevisionをもう一度有効にする（同じ手順、epochも進む）。revisionは不変なので、戻した先は前と同じ文書である。
- `expected`と`target`が同じなら400。何も変えない有効化で、epochを進めないためである。

### 5. ホストの読取り（有効なpolicy）

- `openPolicySource`は、tenantの有効なpolicyを、使うたびにDBから読む（`policies.get(tenantId)`）。複数のホストのprocessでも、有効化の後に古いpolicyを使い続けない。
- 保存したbytesは、load時にもADR-024の検査をし、digestを計算し直して、保存したdigestと照合する。行の値（policy ID、revision、tenant）が文書と一致すること、catalogのdigestがホストのcatalogと一致することも確かめる。
  - どれかが違えば、そのrevisionは使わない（そのtenantの要求はすべて拒否する。ログは`policy_refused`と理由）。
- compileの結果は、tenantとdigestをキーに、上限付き（64件）でキャッシュする（ADR-015。判定結果のキャッシュではない）。
  - 行の確認は、キャッシュがあっても使うたびに行う（PR #24のレビュー）。読んだbytesのdigestを計算して保存したdigestと比べ、compileした文書と行の値（policy ID、revision、tenant）、catalogを照合する。キャッシュのキーは、計算したdigestである。キャッシュ済みのdigestを名乗る別の行（bytesか値が違う）は、キャッシュから答えず、拒否する。
- 読取りprofileは、ホストの設定（tenantごとのファイル）のままにする。有効なpolicyのdigestごとにcompileしてキャッシュする。
- `createHost`の`policies`・`protections`は、`get(tenantId)`を持つ物ならよい（I1-05までの`Map`も、このsourceのviewも使える）。

### 6. receiptとevent（ADR-041）

- 各operationは、クライアントの`operationId`を持つ。fingerprintは次のとおり。
  - 公開: purposeと文書のdigest。
  - 有効化: purpose、`expected`、`target`。
- 同じtransactionで、変更・receipt・eventを確定する。eventかreceiptが書けなければ、全体をrollbackする（503）。
- receipt: purposeは`policy.publish`・`policy.activate`。resource typeは`PolicyRevision`・`ActivePolicy`。resource IDはpolicy ID、versionはrevision。
  - `GET /v1/operations/:id`で読める。見え方の規則はticketと同じ（主体とmembershipが有効な間）。この経路は、ticketの`writer`かPAPのどちらかを渡せば出る（PR #24のレビュー）。
  - transactionの前の拒否（権限、文書、target）の前に、同じoperationのreceiptをもう一度探す（PR #24のレビュー。ADR-041 §2の3）。別の実行が、最初の確認の後に同じoperationを確定していれば、receiptから答える。
- event:

```json
{
  "eventId": "<uuid>", "type": "policy.activate", "occurredAt": "<ISO 8601>",
  "scope": { "tenantId": "...", "resourceType": "Policy", "resourceId": "<policy ID>" },
  "decision": { "subjectId": "...", "subjectKind": "human", "action": "activate",
                "authority": "host", "permission": "policy.activate", "outcome": "allow" },
  "operation": { "operationId": "...", "decisionId": "<uuid>", "status": "committed", "resourceVersion": "3",
                 "policyRef": { "id": "...", "revision": 3, "digest": "sha256:..." },
                 "previous": { "id": "...", "revision": 1, "digest": "sha256:..." }, "policyEpoch": 4 }
}
```

  - 公開のeventには、`previous`と`policyEpoch`はない。
  - 文書の中身（規則、role、条件）は入れない。policyはID・revision・digestで指す（INV-14）。
- ログには、ID・digest・文書を書かない。

### 7. API（参照ホスト、PAPを渡したときだけ）

| Method / path | 権限 | 本文 | 成功 | 拒否 |
|---|---|---|---|---|
| POST /v1/policies | `policy.publish` | `{"operationId","document":"<JSONの文字列>"}` | 200 `{"receipt","policy":{policyId,revision,digest}}` | 404（権限なし）、400 `invalid_policy`・`bad_request`、409 `revision_conflict`・`operation_conflict`、503 |
| GET /v1/policies/active | どちらか | — | 200 `{"policy":{…}\|null}` | 404 |
| PUT /v1/policies/active | `policy.activate` | `{"operationId","expected":<ref>\|null,"target":<ref>}` | 200 `{"receipt","policy":<target>}` | 404（権限なし、targetなし）、400、409 `policy_conflict`・`operation_conflict`、503 |

## Alternatives

- **tenantのpolicyでPAPを認可する（catalogに`publish`等を加える）:** 公開するpolicyが、自分の公開の権限を広げられる（S18）。却下。
- **公開でepochを進める:** 判定の変わらない公開で、tenantの全員の読取り・cursorが失効する（ADR-016で避けた粒度）。却下。有効化で進める。
- **revisionの上書き、UPSERT:** INV-18に反する。却下。
- **revisionをホストが採番する:** digestの対象のbytesに番号が入らない。文書とrevisionの対応が、DBの行だけになる。却下。
- **文書をJSONの値として受ける、または本文そのものを文書にする（`operationId`はheader）:** 前者は、ホストの再直列化したbytesを保存することになる（§3）。後者は、他の経路と本文の形が揃わない。文字列で受ける。
- **CASの`expected`をrevisionだけにする:** 同じ番号の別の文書（別tenant、作り直したDB）を取り違える。digestまで比べる。
- **読取りprofileもPAPで公開する（D1-02の引継ぎ#6）:** 需要と形（policyとの束縛、revision）が決まってからにする。今はホストの設定のまま、有効化の前に、targetに対してcompileできることだけを確かめる。
- **職務分離（公開した主体は有効化できない）、複数人の承認:** U1（管理UI）で、draftの管理と一緒に決める。

## Security invariants

INV-18（不変revision、権限のある公開、CAS有効化）、INV-05（compiled policyとrevision・digestの一意な組。load時の再照合）、INV-11（有効化の前の判定でcommit・返却しない。epochを同じ文で進める）、INV-15（変更・receipt・outboxは同じtransaction）、INV-14（eventとログに文書を出さない）、INV-02（revision・権限・有効なpolicyはtenantごと）

## Compatibility

- 表`policy_revisions`・`pap_permissions`と、tenantsの列`active_policy_id`・`active_revision`、triggerを加える。`createDatabase`は、作成時のrevision（`policies`）とPAPの権限（membershipの`papPermissions`）を受ける。
- `createHost`に`pap`（sourceとadmin）を加える。渡さなければ、PAPの経路は404。`policies`・`protections`の形（`get`）は変えない。
- `policy.mjs`の`documentOf`（bytesの検査）と`sha256`をexportした。`readDocument`の挙動は変えていない。
- coreとenforcementの変更はない。contracts/11 §4の表にPAPの行はない。参照ホストの例として、この記録とADRに置く。
- I3-01c（ADR-037）: PostgreSQLでは、有効化はtenantの行を`FOR NO KEY UPDATE`でロックしてからCASする（更新の`FOR SHARE`と衝突するので、途中の更新を待つ）。公開は同じpolicyの公開者をadvisory lockで直列化する（tenantの行に触れず、更新と互いに待たない）。権限は主体と権限の行を`FOR SHARE`でロックしてから読む。意味（CAS、epochの前進、revisionは増えるだけ、権限はホストの表）は変わらない。

## Verification evidence

I1-06（[記録](../measurements/I1-06-pap-publication.md)）。PostgreSQLでの同じ規則はI3-01c（[記録](../measurements/I3-01c-receipts-outbox-pap.md)）。

## Rollback

`pap`を渡さなければ、PAPの経路は出ない。`policies`・`protections`に`Map`（`activatePolicy`でファイルから作った物）を渡せば、I1-05までの挙動になる。表とtriggerは、読取り・更新の経路に影響しない。
