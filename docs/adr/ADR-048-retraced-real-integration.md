# ADR-048 | Retracedとの実結合（I09）: targetのIDの修飾、未知の結果の扱い、閲覧scope、固定版の扱い

- Status: proposed（I1-09、2026-12-06。採否はPO）
- Date: 2026-12-06
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 05 §3（Retraced）、07 §5（コンテナはdigest固定、integrationの分離）、08 §4 I1、06 S22、ADR-010（Host outbox→Retraced）、ADR-041（outbox）、ADR-043（監査portとRetraced adapter）、ADR-046 §3（dead letterの再投入）

## Context

I1-07は、監査portとRetraced adapterを、swaggerとドキュメントに基づくmockの契約で確かめた（ADR-043）。05 §3は「Retracedの固定版は結合試験後に決定」とし、08 §4はI09（実配送と閲覧scope、mockと区別）が未実施ならI1をConditional Goとする。I1-07の引継ぎは2つあった。

- #1: 実結合（digest固定、実配送、閲覧scope、`fields.eventId`での受信側の重複の扱いの実測）。Retracedを採るか、別のadapterにするか。
- #2: 未知の結果（`timeout`・`unknown_response`）の照合。今は同じeventIdで送り直すだけ。Retracedの検索で`fields.eventId`を探してから送るか。

I1-09は、Retraced v1.13.1をローカルのコンテナで動かした。その上で、参照ホストのoutbox配送から実際に送り、保存・検索・閲覧を確かめた（[I1-09の記録](../measurements/I1-09-retraced-real.md)）。そこで、mockでは見えなかった次のことが分かった。

1. **targetは環境で1つ:** Retracedはtargetを`(environment_id, foreign_id)`で一意に保存し、groupをまたいで共有する。`type`は最初のeventの値が残り、後のeventもその`type`で保存される（nameなどは後の値で上書き）。そのため、resourceのIDだけをtargetのIDにすると、次の2つが同じtargetになる。
   - 同じIDのTicketとProject。
   - 2つのtenantのresource。

   すると、後のeventは違う型で記録される。実測: org-aのTicket `X`の後に、org-bのProject `X`を送ると、後者は`type: Ticket`で保存された。
2. **冪等性のキーがない:** 同じeventを2回送ると、2件として保存される。それぞれに別のIDとhashが付く（hashはRetracedが付けたIDを含む）。mockは、同じbytesに同じhashを返していた。
3. **受理から検索まで遅れがある:** 単体のeventは、まずbacklogの表に入る。毎秒のtick（`every_second`）がそれを取り込み、processorが正規化してから検索に出る。processorを止めると、201とreceiptを返したeventが、止めている間は見つからない。
4. **未知の結果:** timeoutした送信も、Retracedが受け取っていれば保存されうる。実測では、APIを止めてtimeoutさせ、再開すると1件が保存されていた。その後の再送で2件になった。
5. **検索:** PostgreSQL検索（`PG_SEARCH`）の自由語は`to_tsvector('english', doc)`で照合する。`fields`のキーで絞る構文はない。`e-1`で検索すると`e-1-2`も見つかる。
6. **閲覧scope:** viewer tokenはgroupで絞られる（`group_id`）。`target_id`を付けると、さらにそのtargetに絞られる。
   - 検索語で別のgroupを指定しても、そのgroupのeventは返らない。
   - publisherのkeyは、プロジェクトの全groupを検索できる。
   - viewer descriptorは、作成から5分間、何度でもsessionを作れる。
   - sessionなし・偽のsessionの検索は500になる（401ではない）。
   - viewerの検索自体が、そのgroupに`audit.log.view`（crud `r`）として記録される。
7. **配布されている版:** 公開イメージ（2024-11-06作成）の土台は、Node 20.17.0（2026-04-30にEOL）とAlpine 3.19（2025-11-01にEOL）。rootで動く。cron（supercronic）はamd64版だけが同梱されていて、arm64では動かない。

## Decision（提案）

### 1. targetのIDを修飾する（adapterの契約変更）

- adapterは、targetのIDを`<tenant>/<resource type>/<resource ID>`とする。各部分の`%`と`/`はpercent-encodingする（`retracedTargetIdOf`、`@accesskit/audit/retraced`から公開）。
  - これで、違うscopeが同じtargetのIDになることはない。
  - `type`は今までどおりresourceの型。
- targetに絞ったviewer tokenは、ホストがこのIDで要求する。
- actorは今までどおり、主体の不透明IDをIDにもnameにも使う。環境で共有されるが、nameはIDと同じなので、eventの記録は変わらない（§Consequences）。

### 2. 未知の結果は照合せず、同じeventIdで送り直す（I1-07 #2）

- 送る前の検索で「保存されていない」ことは決められない。受理から検索までの遅れ（Context 3）と、timeoutした送信が後で保存されること（Context 4）があるからである。
- したがってadapterとoutboxは今までどおりとする。配送は**少なくとも1回**で、同じevent IDで送り直す。送る前の検索はしない（publisherのkeyで検索する権限も要らない）。
- **読む側の重複の扱い:** Retracedのeventを読む側（ホストの閲覧、export、照合）は、`fields.eventId`の完全一致で1件にまとめる。
  - 自由語の検索は近い値も返す（Context 5）。そのため、結果を`fields.eventId`で絞り直す。
  - outboxの`delivered_ref`は、最後に成功した送信のRetracedのIDである。同じeventIdで保存されたのがその1件だけとは限らない。

### 3. 閲覧scope（06 S22）

- ホストは、利用者を認証して認可した後、viewer descriptorを`group_id = tenant`で要求する。targetに絞るときは`target_id = retracedTargetIdOf(scope)`を付ける。
  - publisherのkeyは全groupを読めるので、ホストのサーバーの外に出さない。
- viewer descriptorは5分間何度でも使えるbearerの秘密として扱う。
  - 認証した経路で、その利用者にだけ渡す。
  - ログに出さない。
  - 1回の閲覧ごとに要求する。
- viewerの検索はRetracedが自ら記録する（`audit.log.view`）。ホストのoutboxのeventではない。

### 4. 結合試験の構成（I09の試験に限る）

`examples/reference-host/retraced/`の`compose.yaml`・`run.mjs`・`i09.integration.mjs`。起動は`pnpm run test:retraced`。

- **イメージ:** すべてmulti-archのindexのdigestで固定（retraced 1.13.1、postgres 16.4、nsq v1.2.1）。
- **最小構成:** Elasticsearchは使わない（`PG_SEARCH`）。
- **tick:** cronの代わりに`every_second`だけを毎秒発行する。
- **ネットワーク:**
  - postgres・nsqd・processor・tickは、内部ネットワークだけに置く（外へ出られない）。
  - APIは、portを出すためだけに2つ目のネットワークにも置く。portはloopbackのアドレスに、一時的な番号で出す。
  - analytics・GeoIPの同期は切る。
- **後始末:**
  - DBはtmpfsに置く。
  - 実行ごとに乱数の秘密（DBのpassword、HMAC、admin token、publisherのkey）を作る。ファイルにも出力にも出さない。
  - 終わると`down -v`で消す。所有のlabel`org.accesskit.owner=i1-09`と、専用のproject名を使う。
- **CI:** `pnpm test`とCIには入れない（Dockerとイメージの取得が要る）。Gateと、adapter・outboxの経路を変えたときに実行する。

### 5. Retracedの採否

- **I1（参照ホスト）:** Retraced v1.13.1はI09を満たす（実配送、閲覧scope、重複の扱いの実測）。I1の監査portの実結合先として使ってよい。
- **本番相当:** 公開イメージはそのまま採らない。土台がEOLで、上流のreleaseが止まっているからである（Context 7、I1-07 §2）。採るなら、次のどれかをPOが決める。
  - 上流のsourceを保守された土台でbuildし、scanする。
  - 保守を引き受ける。
  - 監査portの別adapterにする（05 §3）。

  監査portはRetracedに依存しないので、どれにしてもホストとoutboxは変わらない。

### 6. mockの整合

mock（`test/support/retraced-mock.mjs`）の次の点を実際のサーバーに合わせる。

- hashは、mockが付けたIDを含めて計算する（同じbytesでも2つのhash）。
- 未知のpropertyが400であることは、実際のサーバーも同じ。swaggerは`additionalProperties`だが、v1.13.1は拒否する。

## Alternatives

- **送る前に検索する（I1-07 #2の案）:** 遅れとtimeout後の保存があるため、重複を防げない（Context 3・4）。publisherのkeyに全groupの読取りを使わせることにもなる。
- **`external_id`にeventIdを入れる:** Retracedは`external_id`を完全一致で検索できる。ただし一意の制約はないので、重複は防げない。読む側の照合には使えるが、`fields.eventId`で足りる。今は送る項目を増やさない（必要になれば、別のdeltaで加える）。
- **targetのIDをtypeだけで修飾する（`<type>/<id>`）:** 型の取り違えは防げる。しかし、tenantの間でtargetの行（nameなどの上書き、件数）を共有する。groupをtenantにしているので、tenantも含める。
- **Retracedのbulk API（`/event/bulk`）:** backlogを経ずに`ingest_task`へ入る。1件ずつの分類と再送の単位が変わるため、I1では採らない。

## Security invariants

- INV-14: 送る・保存される・ログに出るものに、値・文書・token・秘密を含めない（I09で、保存されたeventに値がないことを確かめた）。
- INV-15: eventのscopeは作成時に固定し、送る前に照合する。targetのIDはscopeから決まり、違うscopeで同じにならない。
- 06 S22: 閲覧はgroup（tenant）で絞り、publisherのkeyはホストの外に出さない。

## Compatibility

- **adapter:** targetのIDが変わる（`t-1` → `org-a/Ticket/t-1`）。これまでに送ったeventのtargetは、元のIDのまま残る。I1以前に本番の送信はない。
- **公開面:** `retracedTargetIdOf`を加える。
- **mock:** hashの計算が変わる。I1-07の試験の該当行を直した。
- **ルートの`package.json`:** `test:retraced`を加える。CIは変えない。

## Consequences

- actorは環境で共有される。同じ主体IDが2つのtenantにあると、Retracedのactorの行（件数、最終活動）を共有する。eventのactorのnameはIDと同じなので、記録の内容は変わらない。
- 読む側は、`fields.eventId`の完全一致で重複をまとめる必要がある。

## Verification evidence

I1-09（[記録](../measurements/I1-09-retraced-real.md)）。

## Rollback

- §1を戻すと、型の取り違えが再び起きうる。
- §2はadapterとoutboxを変えていない。
- §4は試験の構成だけなので、消しても製品に影響しない。
