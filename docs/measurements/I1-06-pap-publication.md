# I1-06 | PAP公開とversion（不変revision・認可・epoch）

- 実施日: 2026-12-05 JST
- ブランチ: `i1/06-pap-publication`（main `58b9320`の上）
- 受入: I08（policy有効化: 権限・CAS・epoch bump・監査）
- 関係: INV-18（不変revision、権限のある公開、CAS有効化）、06 S18、03 §4、ADR-024の実装条件（公開時とload時に同じ手順でdigestを照合）、I1-05の引継ぎ#6（公開の操作にreceiptとevent）
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite 3.54.1）、pnpm 12.23.0、TypeScript 6.0.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/src/db.mjs` | 表`policy_revisions`（保存bytes・digest・catalogのdigest・公開者・event ID）と`pap_permissions`。tenantsに有効なrevisionの参照（外部キー）。trigger: revisionは一度だけ、同じpolicy IDのどのrevisionより大きいときだけ挿入、変更・削除なし。参照の変更はtenant policy epochを進めるUPDATEでなければ拒否。権限は変更しない（追加と削除だけ）。`createDatabase`が作成時のrevisionと権限を受ける |
| `src/pap.mjs`（新規） | `openPolicySource`: tenantの有効なpolicyを使うたびにDBから読み、保存bytesをADR-024で検査し直し、digest・行の値・catalogを照合してcompile（digestごとにキャッシュ）。読取りprofileも有効なpolicyに対してcompile。`openPolicyAdmin`: 公開と有効化の`BEGIN IMMEDIATE`のtransaction（receipt → 主体と権限 → revisionの増加／CAS・target → 変更・event・receipt） |
| `src/host.mjs` | `POST /v1/policies`、`GET`・`PUT /v1/policies/active`（`pap`を渡したときだけ）。本文の読込みを共通化（`readJsonObject`）。receiptからの応答（PAP用）。transactionの例外は503 |
| `src/directory.mjs` | `papPermitted`（主体・membershipが有効で権限がある）、`setPapPermissions`（試験用の合成の管理） |
| `src/policy.mjs` | bytesの検査を`documentOf`に分けた（ファイルからの`readDocument`は同じ挙動）。`sha256`をexport |
| `test/pap.test.mjs`（新規、16件。うち3件はPR #24のレビューで追加） | §3、§5 |
| ADR | ADR-042（proposed）を追加。ADR-016・ADR-024・ADR-041・READMEを更新した |

coreとenforcementのコードは変えていない。新しい依存はない。

## 2. 仕様（ADR-042）

- **公開:** 本文`{"operationId","document":"<policyのJSONの文字列>"}`。文字列のUTF-8のbytesを、ADR-024の検査（UTF-8、BOMなし、重複キーなし）、ホストのcatalogでの全体のcompile、tenantの一致の後に、不変のrevisionとして保存する。
  - revisionは、同じpolicy IDのどの保存済みrevisionより大きいこと（違えば409 `revision_conflict`）。
  - 判定は変わらない。epochも進まない。
- **有効化:** 本文`{"operationId","expected":<ref>|null,"target":<ref>}`（refは`{policyId, revision, digest}`）。
  - 今の有効なrevisionが`expected`なら（CAS。違えば409 `policy_conflict`）、`target`に切り替える。
  - 同じ1つのUPDATEで、tenant policy epochを1つ進める（triggerが、進めない切替を拒否する）。
  - 前のrevisionを有効にし直すのが、戻す手順である。
- **権限:** ホストの`pap_permissions`（`policy.publish`・`policy.activate`）。tenantのpolicyでは与えられない。主体とmembershipが有効なときだけ効く。transactionの前と中で確かめる。権限のない主体には404。
- **receiptとevent:** ADR-041と同じく、変更と同じtransactionで書く。eventはpolicyをID・revision・digestで指し、文書の中身は入れない。有効化のeventには、前のrevisionと新しいepochを入れる。
- **load:** ホストは、有効なrevisionの保存bytesのdigestを計算し直して照合する。違えば（またはcatalogが変わっていれば）そのrevisionを使わず、tenantの要求をすべて拒否する。

## 3. 検証

| コマンド | 結果 |
|---|---|
| `pnpm test`（typecheck、check:generated、check:boundariesを含む） | 334 tests / pass 334 / fail 0（I1-05の321件に13件を加えた）。PR #24のレビューの修正の後は337 tests / pass 337（§5） |
| `node --test examples/reference-host/test/` | 99件pass |
| `node --test examples/reference-host/test/pap.test.mjs examples/reference-host/test/operation.test.mjs examples/reference-host/test/write.test.mjs`（5回続けて） | 5回ともfail 0 |
| `pnpm run package:check` | ok（exit 0）。パッケージの内容は変えていない |

`pnpm run bench`は実行していない。core・enforcementのコードは変えていないため。

| 試験（`test/pap.test.mjs`） | 内容 |
|---|---|
| I08: 権限なし | catalogのrole（agent・admin）だけの主体、公開だけ・有効化だけの権限の主体: 権限のない操作は404（本文は`code`と`correlationId`だけ）。`GET /v1/policies/active`も同じ。<br>・権限のない主体には、文書が不正でも400ではなく404（文書の検査より前に権限を確かめる）。<br>・membershipか主体を無効にすると、権限は効かない。<br>・revision・event・tenantの行は変わらない。PAPを渡さないホストでは経路がない |
| I08: transactionの中の権限 | transactionの前の確認の後に権限を外すと、公開・有効化とも404（ログは`rejected`と`denied`）。何も保存・切替しない |
| I08: 公開 | 保存したbytesが送った文字列のUTF-8と一致し、digest・catalogのdigest・公開者が入る。<br>・receiptの形とevent（scope、decisionの`authority: host`と権限、operationの`policyRef`）が一致する。<br>・eventの本文に規則の中身（`grants`、rule ID、条件）を含まない。ログにID・digestはない。<br>・公開しても、有効なrevision・主体のepoch・ticketの応答は変わらない |
| INV-18: 上書きなし | 同じrevision（別の内容）、前のrevision: 409 `revision_conflict`。<br>・DBに直接: revisionの変更・削除・`INSERT OR REPLACE`、epochを進めない参照の変更、保存していないrevisionへの参照: triggerか外部キーが拒否する |
| ADR-024: 公開時の検査 | 重複キー、BOM、JSONでない、objectでない、schema違反（`manage`）、semantic違反（未登録のrole、rule IDの重複）、別tenantの文書: 400 `invalid_policy`。<br>・孤立surrogate、空、文字列でない文書、余分なキー、`operationId`なし: 400 `bad_request`。<br>・何も保存しない。別tenantの主体は、自分のtenantにだけ公開できる |
| I08: CASとepoch | 有効化で参照とtenant policy epochが1つのUPDATEで変わり、主体の合成epochも変わる。<br>・新しいrevision（agentの`internalNote`の読取りを外した物）が、すぐにticketの応答を決める。<br>・eventに前のrevisionと新しいepoch。<br>・古い`expected`: 409 `policy_conflict`、epochは変わらない。<br>・保存していないtarget、digestの違うtarget: 404。`expected`と`target`が同じ: 400。<br>・前のrevisionを有効にし直すと、epochがもう1つ進み、元の応答に戻る |
| I08: 並んだ有効化 | 同じ`expected`から別のtargetへの2つの有効化を同時に送ると、200と409が1つずつ。epochは1つだけ進む |
| ADR-016: 有効化の前の判定 | ticketの更新の判定とtransactionの間に有効化すると、transactionは`stale`、新しいrevisionで判定し直して確定する（evidenceのpolicyのrevisionは新しい物）。<br>・有効化の前のcursorは、有効化の後に400 `invalid_cursor` |
| INV-15 | eventかreceiptが書けないと（試験用のtrigger）、公開も有効化も503（ログは`commit_unknown`）。revisionもtenantの行も変わらない |
| ADR-041: 再送 | 同じ公開・有効化の再送はreceiptから答え、revisionは1件、epochは1つだけ進む。<br>・同じIDで別の内容は409。<br>・membershipを無効にすると、同じ内容でも別の内容でも404 |
| ADR-041: 並んだ同じoperation | transactionの直前に同じoperationを確定させると、後の実行はtransactionの中でreceiptを見つけ（`duplicate`）、receiptから答える。revisionは1件、epochは1つだけ進む |
| ADR-024: load時 | digestの合わない行（APIを通さずに挿入）を有効化しようとすると400。<br>・APIを通さずに有効にすると、そのtenantの要求は404（ログは`policy_refused`と`digest_mismatch`）。他のtenantは影響を受けない。<br>・catalogを変えたホストでは、前のcatalogでcompileしたrevisionを使わない（`catalog_changed`）。有効化も400 |
| 再起動 | 新しいsourceとホストが、同じDBの有効なrevisionを使う |

## 4. 欠陥注入

`src/pap.mjs`・`src/host.mjs`の1か所ずつを壊し、`test/pap.test.mjs`を実行した（壊した後、元に戻した）。

| 壊した箇所 | 結果 |
|---|---|
| transactionの中の主体・権限の確認をなくす | fail 8 |
| 有効化のCAS（`expected`の比較）をなくす | fail 3 |
| load時のdigestの照合をなくす | fail 1 |
| load時のcatalogの照合をなくす | fail 1 |
| 公開のrevisionの増加の確認（アプリ側）をなくす | fail 1（triggerが拒否し、409ではなく503になる） |
| 公開の文書のtenantの確認をなくす | fail 7 |
| 公開の、transactionの前の権限の確認をなくす | 最初はfail 0。権限のない主体に不正な文書を送る試験を加え、fail 2 |
| transactionの中のreceiptの確認をなくす | 最初はfail 0。並んだ同じoperationの試験を加え、fail 2 |

最初の6件は、試験が12件の時点の結果である。後の2件は、試験を加えた後に実行し直した。

## 5. PR #24のレビューの修正

**指摘1（P2）: キャッシュ済みのdigestを名乗る行が、確認なしに使われる。** compileの結果を(tenant, 保存したdigest)でキャッシュし、キャッシュがあれば行を確かめずに返していた。有効なrevisionをキャッシュした後に、同じdigestを名乗る別の行（同じbytesで別のrevision番号、または別のbytes）を有効化すると、確認を通っていた。triggerを外さなくても、そのような行は挿入できる。

- **修正:** 使うたびに行を確かめる。読んだbytesのdigestを計算して保存したdigestと比べ、compileした文書と行のpolicy ID・revision・tenant、catalogを照合する。キャッシュのキーは計算したdigestで、キャッシュするのはbytesのcompileだけにした。
- **試験:** revision 1をキャッシュした後、revision 1のdigestを持つ2つの行（revision 1のbytesでrevision番号30、別のbytesでrevision番号31）を挿入する。どちらの有効化も400 `invalid_policy`で、有効なrevisionは変わらない。修正の前は200で、有効化できた。

**指摘2（P2）: PAPだけのホストで、`GET /v1/operations/:id`が出ない。** 経路はticketの`writer`があるときだけだった。PAPの操作もreceiptを書くのに、応答を失ったクライアントが照会できなかった。

- **修正:** `writer`かPAPのどちらかがあれば、経路を出す。
- **試験:** `writer`なし、PAPありのホストで公開し、そのreceiptを`GET /v1/operations/:id`で読む（200）。PATCHは405のまま。修正の前は404だった。

**指摘3（P2）: 別の実行が同じoperationを確定した後、権限を外されると404になる。** 最初のreceiptの確認の後に、別の実行（別のホストのprocess）が同じoperationを確定し、その後で権限を外された（membershipは有効）場合を考える。transactionの前の権限の確認で404を返し、transactionの中のreceiptの確認には届かなかった。同じ内容の再送は200になる。

- **修正:** transactionの前の拒否（権限、文書、target）の前に、receiptをもう一度探す。あれば、receiptから答える（見え方と内容の確認を含む）。ticketの更新（I1-05 指摘6）と同じ。
- **試験:** 公開と有効化のそれぞれで、権限の確認の直前に、同じoperationを別に確定させ、権限を外す。どちらも200で、receiptから答える（ログは`replayed`）。修正の前は404だった。

**結果:** `pnpm test`は337 tests、pass 337。

## 6. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | draftの管理、保存したrevisionの文書の閲覧・比較、職務分離（公開した主体は有効化できない等）、複数人の承認 | U1 |
| 2 | PAPの権限の付与・剥奪の経路と、その監査。今は試験用の合成の管理（`setPapPermissions`）だけ | ホストの管理機能（U1と合わせて） |
| 3 | catalogの公開と版（今はホストのファイル。変えると、前のcatalogのrevisionはすべて使えなくなる）。読取りprofileの版（今はホストのファイル） | I1-08の第二fixtureで要否を判断 |
| 4 | PAPのeventの配送（eventの形は§2） | I1-07 |
| 5 | 第二fixtureのGateで、policyをPAPで公開・有効化する | I1-08 |
| 6 | PostgreSQLでの有効化のCAS（行ロックか条件付きUPDATE）とrevisionの一意性 | I3-01 |
| 7 | `policy_refused`を運用指標に出す（今はログだけ。要求ごとに出る） | I1-08（Gate）までに |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 7. 依存差分

外部依存の追加はなく、lockfileの差分もない。

## 8. 安全上の残余リスク・未検証

- **職務分離なし:** 1人の主体が公開と有効化の両方の権限を持てる。両方を持つ主体は、1人でpolicyを変えられる（監査には残る）。
- **権限の管理は合成:** 権限を付与・剥奪するAPIはなく、その操作の監査もない。
- **読取りprofileはホストの設定:** policyと一緒に版を持たない。ファイルの変更は再起動で効き、監査されない。有効化の前のprofileのcompileの確認は、今のprotector-jsonではcatalogにしか依存しないので、試験していない。
- **catalogの変更:** ホストのcatalogを変えると、前のcatalogでcompileしたrevisionはすべて使えなくなり、そのtenantは全拒否になる（fail closed）。作り直したrevisionを公開・有効化するまで続く。
- **policyとprofileの読込みの間の有効化:** 要求の最初に`policies.get`と`protections.get`を別々に読む。その間に有効化されると、profileとpolicyのrefが合わず、protectorがその要求を拒否する（404か503。fail closed）。
- **有効化はtenantの全員を失効させる:** cursor・応答待ちの本文はすべて作り直しになる（ADR-016の設計どおり）。
- **revisionは削除しない:** 保管期間と容量は決めていない。
- **文書の閲覧なし:** 有効化する前に、保存した文書をAPIで読む経路はない（digestで確かめる）。
- **時刻:** `published_at`・`committedAt`はホストの時計。
- **ADR-042はproposed:** 採否はPOが決める。
