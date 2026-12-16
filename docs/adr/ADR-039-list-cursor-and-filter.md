# ADR-039 | 一覧のcursor（server-side handle、キーセット）と、開示fieldに限るfilter（`QueryPlan.disclosedFields`）

- Status: accepted（DOC-02、2026-12-16 PO決定）。起案: I1-03、2026-12-05
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-007（限定query plan）、ADR-038（QueryPlanの契約）、ADR-016（二層のepoch）、ADR-023（allow以外は同じ404）、03 §5、04 §5（cursor 5分）、contracts/11 §4（`GET /v1/tickets?cursor=...`）、12 INV-11・INV-12・INV-14

## Context

I1-03の受入はI04である。cursorを、別の主体・filter・epoch・期限で拒否する。I10のうち一覧の部分（無関係な主体のrole変更でcursorが失効しない。対象の主体は失効する）も、ここで確かめる。

03 §5は次を定めている。

- 認可済み集合のキーセットpaging（固定sort、安定IDのtie-break）。
- cursorはopaqueなserver-side handle（初期）。tenant、principal、action、policy ref、epoch、filter/sort、position、有効期限をサーバーで束縛する。
- 別利用者・filter・失効・期限切れで拒否する。総件数は初期返さない。

contracts/11 §4は一覧に「allow-listed filter」を置く。I1-02の一覧にはfilterがない。

**filterの問題:** filterはfieldの値で行を絞る。主体の行に、そのfieldを開示しない行があると、どの行が返るかで、そのfieldの値が分かる。例: l1-responderのgrantは`status`を開示しない（`id`・`title`だけ）。`?status=open`で絞れると、返った行の`status`が分かる。行の開示fieldは行ごとの`authorize`が決める（候補のうち、一致したgrantのfieldの和）。そのため、ホストだけでは、filterしてよいfieldを決められない。

## Decision（提案）

### 1. `QueryPlan.disclosedFields`（ADR-038への追加）

`ok`のplanに`disclosedFields: readonly string[]`を加える。

- **定義:** すべての候補grantが開示するfield（各grantの`fields`の共通部分）。actionの`fields`の中で、`hardProhibitedFields`を除く。actionの`fields`の順に並べる。
- **性質:** planの集合のどの行も、`authorize`の`fields`に`disclosedFields`をすべて含む。`authorize`は、一致したgrantのfieldの和を返す。allowの行は、少なくとも1つの候補grantに一致する。そのgrantは共通部分を含む。
- **用途:** ホストは、`disclosedFields`にあるfieldでだけ、filter・sortしてよい。返る行から、行が見せないfieldの値は分からない。

例（例のpolicy）: employeeは`id, title, status`。agentは`id, title, status, internalNote`。agentとemployeeを両方持つ主体は`id, title, status`（`internalNote`はemployeeのgrantにない）。l1-responderは`id, title`。

### 2. filter（参照ホスト）

- **allow-list:** ホストの固定の表で、queryの名前を、catalogのfield（`disclosedFields`で確かめる）とcatalogの属性（SQLで比べる）に対応させる。参照ホストは`status`だけ（field `status`、属性`status`）。値1つとの等価だけを扱う。
- **開示の確認:** filterのfieldが`disclosedFields`になければ、adapterが`unsupported`（`filter_not_disclosed`）を返し、ホストは400にする。この拒否は主体のgrantだけで決まり、行には依存しない。
- **保護の確認（PR #21のレビュー）:** grantが開示しても、読取りのprofileがそのfieldを除く（remove）・塞ぐ（block）・置き換える（mask）なら、応答にその値は出ない。そのfieldでfilterできると、返る行から値が分かる。ホストは、profileの保護後の出力schema（`protectedSchemaOf`）にそのfieldがあり、固定値（`const`）でないときだけfilterを受ける。違えば400（`filter_not_shown`）。
- **ページの最終確認（PR #21のレビュー）:** 読み直した各行が、認可したversionのままで、かつfilterに一致することを確かめる。一覧の後、読込みの前に変わった行は、filterと食い違うまま返らない（作り直す）。
- **値:** percent-decodeした文字列（`+`は空白にしない）。空、NUL byteを含む、2,048 UTF-8 bytesを超えるものは400。比較は束縛変数と`COLLATE BINARY`。
- **順序:** filterはplanのWHERE句の後、`ORDER BY`・`LIMIT`の前に置く。planの外の行は、filterの結果にも、ページの位置にも影響しない。

### 3. cursor（参照ホスト）

- **キーセット:** `ORDER BY id COLLATE BINARY`。次のページは`id > <前のページの最後のID>`。ページの大きさより1行多く読み、次のページがあるときだけcursorを出す（空の最後のページを作らない）。
- **server-side handle:** 32 byteの乱数（base64url、43文字）。サーバーの記録が、次のページを束縛する。
  - tenant、主体のID、resource typeとaction、policy ref（digestとrevision）、`accessEpoch`、filter、sort（`id`）、位置（ページの最後のID）、期限。
  - 期限は発行から5分（04 §5）。記録は最大`maxCursors`件（既定10,000）で、古いものから消す。
- **応答:** `{"items":[…],"nextCursor":"<handle>"}`。次のページがなければ`nextCursor`はない。総件数は返さない。
- **使うとき:** `?cursor=<handle>`に、発行時と同じfilterを付ける。ページの大きさ（`limit`）は変えてよい。
  - planを作る前に: 記録がない（`unknown`）、期限切れ（`expired`）、別のtenant・主体（`actor`）、filterが違う（`filter`）。
  - planを作った後に（staleなsnapshotは1回取り直してから）: planが`ok`でない、主体・type・actionが違う（`plan`）、epochかpolicy refが違う（`stale`）。
  - どの理由でも、400 `{"code":"invalid_cursor","correlationId":…}`の同じ本文にする。理由はログにだけ書く。handle・ID・主体はログに書かない。
  - `expired`・`plan`・`stale`は記録を消す。`actor`・`filter`・`unknown`は消さない（他人の誤用で、持ち主のcursorを失効させない）。
  - クライアントは、cursorなしで最初からやり直す（04 §5「拒否／再取得」）。
- **ページの中での作り直し:** ページの最終確認で作り直したplanのepochがcursorと違えば、cursorを拒否する（作り直しのページを、古いcursorの続きとして返さない）。
- **epochの粒度:** epochは`t<tenant policy epoch>.p<主体のepoch>`（ADR-032）。無関係な主体のrole変更はcursorを失効させない。主体自身の変更と、tenantのpolicy epochの変更は失効させる（I10）。
- **複数のprocessでの共有（I3-01d、ADR-037）:** 記録をホストの表に置く（参照実装はPostgreSQLの`list_cursors`、試験側）。
  - 束縛の項目、拒否の理由、消す条件は上と同じ。
  - 表はhandleを持たず、そのSHA-256を主キーにする。期限はDBの時計で決める。
  - 表にtenantのRLS policyを置き、確認はセッションのtenantで行う。別のtenantのhandleは`unknown`になる。
  - 記録の数は、全体ではなく主体ごとに限る。全体の上限では、1人の主体のcursorが他の主体のcursorを押し出せる。

## Alternatives

- **filterなし（I1-03ではsortとlimitだけを束縛）:** coreを変えない。しかしI04の「別filterで拒否」を実際に試せない。filterはI1-08に延ばすことになる。POはfilterを入れる案を選んだ（2026-12-05）。
- **filterを`describeAction`のactionFieldsで判定する:** actionが開示し得るfieldは、主体のgrantが開示するfieldではない。l1-responderの`status`のように漏れる。却下。
- **filterを、一致したgrantのfieldの和で判定する:** 和に入っていても、ある行の一致したgrantが、そのfieldを開示しないことがある。却下。共通部分だけが、どの行にも成り立つ。
- **stateless cursor（署名・暗号化したposition）:** 03 §5は初期をserver-side handleにしている。失効・使用の制御がサーバーに残る方を選ぶ。複数のprocessで共有するときは、ホストの共有storeが要る（後続）。

## Security invariants

INV-12（一覧・件数・cursorから漏らさない）、INV-11（epoch・policyが変わった後に古い続きを返さない）、INV-14（ログにhandle・IDを書かない）、INV-02（tenant分離）

## Compatibility

- coreの`QueryPlan`（`ok`）に`disclosedFields`を加える（追加だけ）。ADR-038の型はこの1項目だけ変わる。`packages/core/test/contract.typetest.ts`が正本の形を検査する。
- 参照ホストの一覧の応答に`nextCursor`が加わる。I1-02のページの形（`{"items":[…]}`）は、次のページがないときは変わらない。

## Verification evidence

I1-03（[記録](../measurements/I1-03-list-cursor.md)）。共有storeはI3-01d（[記録](../measurements/I3-01d-list-cursor-index.md)）。

## Rollback

filterとcursorを参照ホストから外す（一覧は最初のページだけになる）。`disclosedFields`は追加だけなので、残しても影響しない。
