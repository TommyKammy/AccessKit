# ADR-060 | 段を合成する層（`@accesskit/facade`）と、許可した送り先だけへのupstreamの呼出し

> 2026-12-21追記　[ADR-070](ADR-070-private-route-registration.md)が配布単位と依存方向、経路のimport先を更新した。Facadeは `@accesskit/gateway/facade`、経路登録はGateway内部とし、基本構成は13単位。以下は当初の決定。

- Status: accepted（DOC-13、2026-12-18 PO決定。提案どおり: 層は新しい製品パッケージ`@accesskit/facade`、Gatewayは印のあるrouteだけを受け印のないhandlerは残さない、upstreamは`@accesskit/gateway/upstream`でv0.1は読取りだけ、`planAccess`が`deny`ならupstreamを呼ばずに404、移すのはチケットのGET・upstreamの型・PATCH、deltaはG1-03b〜e）。起案: G1-03a、2026-12-18。DOC-15の改め案（PATCHの答えのstatus）は2026-12-19 PO決定で案A（§3の文を参照ホストの規則200・400・404・409・500・503に改めた）
- Date: 2026-12-18
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 後続決定　[ADR-063](ADR-063-integrated-ticket-contract.md)を採択した統合ホストでは、第7節の旧入口に関する記述を[一覧](../measurements/V2-07-ticket-list.md)と[受領証照会](../measurements/V2-08-ticket-write.md)に限って更新。両方ともGatewayとFacadeを通るBearer専用経路とし、旧セッションを受け付けない。従来の比較用ホストとPAPは変更しない。
- 関係:
  - 05 §1（Gatewayは限定APIのFacade。各routeの必須の段、HTTP / transport）
  - ADR-059（Gateway）と、その改め案DOC-10の(a)（段の合成はG1-03の層で必ず行う）・(b)（`etag`は証跡のversionから）
  - 06 S05・S13・S15・S23
  - 受入G04・G05（G05の「許可した送り先だけ」）
  - ADR-018（MetricsPort）、ADR-050（出力のDLP）、ADR-056（I2の回答バックエンドのport。proposed）、ADR-058（identity）、DOC-11（一覧の行のpresenter）
  - 12 INV-01・INV-09・INV-10・INV-11・INV-14・INV-17
  - DOC-09 §5（M-2(3) 観測の口、G1-03を分ける案）、DOC-12（v0.1はG1のGateまで）

## Context

05 §1は、Gatewayの各routeに次の段を必須とする: 認証、resource・actionの認可、入力のSchemaとDLP、upstreamの呼出し、出力のSchema・投影・DLP、最終のepochの検査。

G1-02までに、Gateway（`@accesskit/gateway`、ADR-059）は、HTTPと認証の境界になった。routeは`{ method, path, body?, query?, handle }`で、`handle`は任意の関数である。DOC-10 (a)で、POは「Gatewayは境界に限り、段の合成はG1-03の層で必ず行う。Gatewayはその層が作ったroute（印で確かめる）だけを受ける」と決めた。印のないhandlerを残すかと、層の置き場所は、このADRで決めることになっている。

G1-03aの調査（[記録](../measurements/G1-03a-upstream-survey.md)）の要点:

- **段の合成の今:** 参照ホストのGatewayのhandlerが、`enforceRead`（読込み・認可・投影・出力のDLP・封印・最終の検査）を呼ぶ。答えのstatusと`etag`は、handlerが選ぶ。
- **upstream:** まだない。G04（古い応答を返さない、abortを無視する相手の結果も捨てる）と、G05の「許可した送り先だけ」が残っている。
- **Node 26のfetch:**
  - `redirect: 'manual'`で3xxを閉じた結果にできる。Hostヘッダーは呼出し側が変えられない。signalで本文の読取りを止められる（理由も残る）。
  - `Content-Encoding: gzip`は、requestで`identity`を求めても、相手が返せば自動で展開する（142 Bが100,008 B）。ヘッダーは残るので、読む前に拒否できる。
  - Content-Lengthより長い本文は、黙って切る。proxyは、運用者が`NODE_USE_ENV_PROXY`を設定したときだけ使う。
- **既存の部品:** JWKSの取得（G1-01c）とaudit（I1-07）は、fetchをホストから受け、パッケージはネットワークをimportしない。coreの`planAccess`は、行に依らない検査と候補のgrantから、候補がなければ`deny NO_GRANT`を返す。
- **観測:** Gatewayの401・404・413・415・503などを、ホストの指標に出す口がない（DOC-09 M-2(3)）。

## Decision（提案）

### 1. 層の置き場所は、新しい製品パッケージ`@accesskit/facade`

- `@accesskit/facade`は、Gatewayのrouteを、`@accesskit/enforcement`の段で組んで作る。依存はpeerで`@accesskit/gateway`・`@accesskit/enforcement`・`@accesskit/core`・`@accesskit/protector-json`（型）だけ。Honoには直接依存しない。
- `@accesskit/gateway`の`.`は今のまま、認可の部品に依存しない（DOC-10 (a)）。
- 名前は05 §1の「限定APIのFacade」から取る。

### 2. Gatewayは、層の印のあるrouteだけを受ける。印のないhandlerは残さない

- Gatewayに新しいsubpath `@accesskit/gateway/route`を足し、`markRoute(route)`だけを出す。`markRoute`は、routeを凍結した複製にし、Gatewayのmodule内のWeakSetに入れる。
- `createGateway`は、印のないrouteが1つでもあれば`TypeError`で作らない（起動時に分かる）。
- `@accesskit/gateway/route`をimportしてよいのは、`@accesskit/facade`とGatewayの試験だけにする。`scripts/check-boundaries.mjs`に規則を足して、他のパッケージと参照ホストからのimportを違反にする。
- 印は「段を忘れたroute」を防ぐためのもので、同じprocessのホストのコードに対する防御ではない（ホストのコードは信頼の内側）。
- resourceの本文を返さない答え（稼働の確認など）は、facadeの`fixedRoute`で作る。登録のときに決めた一定の答えだけを返し、要求ごとのデータを入れられない。

### 3. facadeのroute

- **`readRoute`（単一のGET）:**
  - 受けるもの: path（`/…/:id`）、`compiled`・`protection`・出力のDLP（ホストの関数で要求ごとに選ぶ）、`load`、`finalCheck`、`refreshPrincipal`、`metrics`、主体からsnapshotを読むホストの関数。
  - 手順: Gatewayの認証 → `enforceRead` → 答え。`enforceRead`のplanは、facadeが要求ごとに作る。
  - 答えはfacadeの閉じた表で決める。ホストはstatusも`etag`も選べない。
    - `deliver`は200、本文は封印したbytes、`etag`は`evidence.decision.resourceVersion`（DOC-10 (b)）。
    - `load`の`HOST_ERROR`は500（Gatewayの`internal_error`）。
    - `load`の`DEADLINE_EXCEEDED`と、出力のDLPが使えない場合（参照ホストのG1-02dの規則と同じ）は503。
    - 他の拒否はすべて404。行の有無と拒否を区別しない。
- **`writeRoute`（PATCH）:** `enforceWrite`で組む。答えの表は参照ホストの今の規則（200・400・404・409・500・503）に合わせ、200の`etag`は応答の再認可の証跡のversionから作る。versionの照合は本文の`expectedVersion`で、`If-Match`の前提条件（412・428）と422は使わない（DOC-15、案A。起案の文は「409・412・422・428・503」で、Gatewayの`ANSWER_STATUSES`から写した誤りだった）。
- **一覧:** G1-03では作らない（§7）。

### 4. upstreamの呼出しは`@accesskit/gateway/upstream`

HTTPの部品なので、Gatewayのsubpathに置く。Honoにも認可の部品にも依存しない。

- **API:** `createUpstream({ endpoints, fetch, credentials?, limits?, observe? })`が`call(name, params, signal)`を返す。
- **endpointの登録:** 名前ごとに、固定の`origin`（`https:`。`http:`は登録で`internal: true`と明示したものだけ）、methodは`GET`だけ、pathの型（`/api/articles/:id`のような固定の型）、受けるContent-Type、statusの表（例: 200は`ok`、404は`not_found`）。
- **送るもの:**
  - URLはendpointから作る。呼出し側が渡せるのは、pathの引数だけ。引数はunreservedの文字だけ（Gatewayのpathと同じ規則）で、外れれば呼ばない。queryは送らない。
  - ヘッダーは`Accept`・`Accept-Encoding: identity`・固定の`User-Agent`と、ホストの`credentials(name)`が返す`Authorization`だけ。入口の要求のヘッダーは転送しない。
  - `redirect: 'manual'`。
- **受けるもの:**
  - statusは表にあるものだけ。表にないstatus（3xxを含む）は`unavailable`。
  - `Content-Encoding`がidentity以外なら、本文を読まずに`unavailable`。
  - Content-Typeは登録した値（UTF-8のcharsetだけ許す）。
  - 宣言のContent-Lengthが上限を超えれば読まない。読んだbytes（fetchが展開した後）とchunkの数を数え、上限で`cancel`する。
  - fatalなUTF-8と`parseStrictJson`（`@accesskit/gateway/json`）。
- **締切:** 要求のsignalと、endpointの締切（`limits.deadlineMs`）の早いほう。本文は、読み終えるか`cancel`する。
- **結果:** 閉じた形で、投げない。
  - `{ status: 'ok', value }`、`{ status: 'not_found' }`、`{ status: 'unavailable', reason }`、`{ status: 'deadline' }`、`{ status: 'aborted' }`
  - `reason`は閉じた値: `bad_status`・`encoding`・`bad_type`・`too_large`・`bad_json`・`network`。
- **observe:** endpointの名前と結果の種類だけ。URL・本文・エラーの文は出さない。
- **v0.1では読取りだけ:** upstreamへの書込み（入力のSchemaとDLPを通した本文を送る）は作らない（06 S15の「初期はread-only」）。入力のDLPの段は、upstreamへの書込みを作るときに足す。
- **配置の要件のまま:** 名前解決の結果の検査（loopback・metadata・private宛の誤接続の防止）と、ネットワークの出口のallow-listは、配置の要件である（05 §1）。

### 5. upstreamを読込みにする`readRoute`（G04）

- facadeの`upstreamLoad(upstream, endpoint, toLoaded)`が、`enforceRead`の`load`を作る。`toLoaded`は、upstreamの値から`LoadedResource`（認可に使うsnapshotとfieldの値）を作るホストの関数である。
- **呼ぶ前の拒否:** facadeは、upstreamを呼ぶ前に`planAccess`を呼ぶ。`deny`（候補のgrantがない、主体がactiveでない、tenantが違うなど）なら、upstreamを呼ばずに404にする。行に依る拒否と同じ答えにする。
- **答え:**
  - upstreamの`not_found`は、`load`が`undefined`を返し、404になる。
  - `unavailable`と`deadline`は503（ホストの誤りの500と分ける）。
- **G04:**
  - 要求のsignalがabortすれば、fetchも止まる。相手がabortを無視して後で答えても、`enforceRead`がその結果を捨てる（E1-02）。
  - upstreamを呼んでいる間に、epoch・policy・versionが変われば、最終の検査が`'stale'`を返す。`enforceRead`は1回だけ読み直し（upstreamを再び呼ぶ）、それでも変われば拒否する。
- 参照ホストの試験では、loopbackのmockのupstreamを使う。I2の回答バックエンド（ADR-056）は、この部品の上に作る候補だが、このADRでは決めない。

### 6. 観測の口（DOC-09 M-2(3)）

- `createGateway`に省略できる`metrics`を足す。形はADR-018の`MetricsPort`と同じ`increment(name, labels)`で、Gatewayは`@accesskit/enforcement`の型をimportしない（同じ形を自分で宣言する）。
- 名前は`gateway_answer`で、labelsは`{ route, status }`だけ。routeは登録したpathの型（例: `GET /v1/tickets/:id`）、statusは数字の文字列。IDと値は出さない。
- 送るのは答えを作った後で、portの例外は答えを変えない。
- upstreamは§4の`observe`で出す。

### 7. 参照ホストで移すrouteと、deltaの分け方

v0.1はG1のGateまで（DOC-12）である。G1のGateに要るのは、Gatewayに登録したrouteの閉鎖性（G03〜G06）であり、参照ホストの全routeをGatewayに移すことではない。

- **G1-03で移すもの:**
  - チケットのGET: facadeの`readRoute`に置き換える。
  - upstreamを読込みにする型を1つ足す（mockのupstream）。
  - PATCH: `writeRoute`。
- **残すもの:** 一覧・receipt（`/v1/operations/:id`）・PAPは、旧入口とセッションのtokenに残す。v0.1のrelease noteに書く。

| delta | 中身 | 受入 |
|---|---|---|
| G1-03a | このADRの起案と調査（コードは変えない） | - |
| DOC-13 | ADR-060のPO決定 | - |
| G1-03b | `@accesskit/gateway/upstream`（§4）。loopbackのmockで、許可した送り先だけ、redirect・encoding・型・上限・締切、abortを無視する相手を試験 | G05（許可先）、G04の一部 |
| G1-03c | `@accesskit/facade`の`readRoute`・`upstreamLoad`・`fixedRoute`、Gatewayの印（§2）と観測の口（§6）、参照ホストのチケットのGETとupstreamの型 | G04、DOC-10 (a)・(b)、M-2(3) |
| G1-03d | `writeRoute`と参照ホストのPATCH | DOC-10 (a)（write） |
| G1-03e | G1のGateの報告（G01〜G06）とSBOMの作り直し | G1のGate |

### G1-03bで実装したこと

§4を実装した（[G1-03bの記録](../measurements/G1-03b-upstream.md)）。決定（DOC-13の1〜6）は変えていない。§4に書いていなかった細部は、次のように決めた。

- **登録:** endpointの名前は`^[a-z][A-Za-z0-9_-]{0,63}$`。`origin`は`new URL(origin).origin`と同じ文字列だけ（path・userinfo・末尾の`/`は不可）。`contentType`は小文字の`application/json`か`…+json`。`statuses`の`ok`は200〜299（204・205を除く）、`not_found`は404・410だけで、3xxは登録できない。知らない項目は`TypeError`。
- **上限（`UPSTREAM_LIMITS`）:** `deadlineMs` 5,000、`maxBytes` 1 MiB、`maxChunks` 4,096、`maxDepth` 32、`maxNodes` 100,000。`createUpstream`の`limits`と、endpointの`limits`で上書きできる。
- **引数:** 1つの正規のsegment（Gatewayのpathの規則、256文字まで）に外れる値は、呼ばずに`not_found`にする（observeは`bad_param`）。503にすると、利用者の入力で503を起こせる。登録にない名前と、パターンの引数と同じでない`params`は、ホストのコードの誤りとして`TypeError`。
- **`reason`に`credentials`を足した:** `credentials(name)`が投げるか、ヘッダーの値（CR・LF・前後の空白なし）でない値を返せば、呼ばずに`unavailable`（`credentials`）。秘密の保管庫の障害を、ネットワークの障害と分けて観測できる。
- **`User-Agent`:** `AccessKit-upstream`（`USER_AGENT`）。
- **締切:** Gatewayと同じく、`setTimeout`を呼出しの終わりに`clearTimeout`する（`check-boundaries`の`clearedTimerIn`に`upstream.ts`）。`credentials`とfetchはsignalと競争させ、abortの後に来たResponseの本文は`cancel`する。呼出し側のsignalがabortしていれば、理由が`TimeoutError`（Gatewayの締切）でも`aborted`。
- **本文の読取り:** Gatewayの`readBody`（G1-02b）を使う。宣言のContent-Lengthが数字でないときも`too_large`（JWKSと同じ）。
- **JWKSの`Content-Encoding`（G1-03a §6）:** このdeltaでは直していない。ADR-058の改めとして分け、DOC-14で案A（`Accept-Encoding: identity`を送り、identityだけを受ける。upstreamと同じ規則）に決まった（[ADR-058](ADR-058-jose-identity-adapter.md)の「改め案（DOC-14）」）。実装はG1-01eで行う。

### G1-03cで実装したこと

§1〜§3・§5〜§7のうち、G1-03cの範囲（`readRoute`・`upstreamLoad`・`fixedRoute`、印、観測の口、参照ホストのチケットのGETとupstreamの型）を実装した（[G1-03cの記録](../measurements/G1-03c-facade.md)）。決定（DOC-13の1〜6）は変えていない。§2・§3・§5・§6に書いていなかった細部は、次のように決めた。

- **`readRoute`のsetupは要求ごと:** `readRoute({ path, prepare, metrics? })`。§3の「受けるもの」は、ホストの`prepare({ principal, id, signal, correlationId })`が要求ごとに返す（`compiled`・`protection`・出力のDLP・主体のsnapshotとepoch・`load`・`finalCheck`は必須、`refreshPrincipal`・`confirm`・`settled`は省略できる）。`undefined`は404、投げる・必須の関数がないsetupは500。pathの引数はちょうど1つで、それがIDである。256文字を超えるIDは、ホストを呼ばずに404。
- **出力のDLPの503は`confirm`で決める:** DLPが動かなかった（`DETECTOR_FAILED`・`DEADLINE_EXCEEDED`・`ABORTED`）とき、ホストの`confirm({ policyRef, accessEpoch, resourceVersion, signal })`がちょうど`true`を返したときだけ503、他は404（G1-02dの規則を、facadeの表に移した）。
- **`settled`:** 答えのstatus・証跡・upstreamの使い方（`UPSTREAM_USES`）・呼ぶ前の拒否の`planReasonCode`を、答えの後にホストへ渡す（本文・値・IDなし）。ホストのログとshadowの比較はここで行う。投げても答えは変わらない。
- **`etag`がない`deliver`は500:** `evidence.decision.resourceVersion`がなければ答えない。
- **`upstreamLoad`の`params`:** 呼出しの引数は`{ id }`か、ホストの`params({ id, principal })`（参照ホストはtenantとID）。
- **呼ぶ前の拒否と`STALE_CONTEXT`:** `planAccess`は読取りのたびに、その時の主体とepochで呼ぶ。`ok`以外は呼ばずに404だが、`deny`の`STALE_CONTEXT`は拒否せず、`enforceRead`の更新ともう1度の決定に任せる（普通の読取りと同じ）。読み直しの2回目は、更新した主体で計画する。（RV-02で改めた。下の「RV-02で改めたこと」）
- **upstreamの`unavailable`は503、ホストの誤りは500:** `toLoaded`が投げれば500、`undefined`なら404。
- **参照ホストのupstreamの型:** `createHost`の`upstreamResources`（pathは他の型とも、ホスト自身のrouteの`operations`・`policies`とも重ならない。PR #89のレビュー）。最終の検査はpolicyとepochだけ（ホストはupstreamの行のversionを持たない）。upstreamの値は、要求したIDと主体のtenantを持つときだけチケットにする。
- **`fixedRoute`:** GETの200だけ。登録のときのJSONの値（plainなobjectと配列、深さ64・node 10,000）を1度だけbytesにし、64 KiB（`MAX_FIXED_BYTES`）まで。pathに引数を持てない。
- **印:** `markRoute`は、plainなobjectで項目が`method`・`path`・`body`・`query`・`handle`だけのrouteの、凍結した複製に印を付ける。印のあるrouteの展開には印がない。
- **`gateway_answer`の`route`:** routeが決まる前の答え（414・URLの400・pathの404・405）は`unmatched`（`UNMATCHED_ROUTE`）。同時実行の上限の503は、そのroute。
- **印のimport元の規則:** `check-boundaries`は、`packages`・`examples`・`test`・`scripts`の下で、`@accesskit/gateway/route`・Gatewayの`dist/`・`src/`への深いpath・相対pathで`mark`に届くimportを、facadeの`src/`・Gatewayの試験・`scripts/package-check.mjs`（公開する`./route`の束の大きさを測る）の外では違反にする。

### G1-03dで実装したこと

§3の`writeRoute`と§7のPATCHを実装した（[G1-03dの記録](../measurements/G1-03d-write-route.md)）。決定（DOC-13の1〜6）は変えていない。§3に書いていなかった細部は、次のように決めた。

- **答えの表は参照ホストの今の規則（200・400・404・409・500・503）:** §3の起案の文は「409・412・422・428・503」だったが、この5つはGatewayの`ANSWER_STATUSES`から写したもので、参照ホストの今の規則ではない（`If-Match`を持たず、期待するversionは本文の`expectedVersion`）。contracts/11 §4は変えないと決めているので、412・422・428は使わない。表は記録の§3.4。§3の文はDOC-15（案A）で改めた。
- **本文はcontracts/11 §4のとおり:** `operationId`・`expectedVersion`・`patch`のちょうど3つ。2つのIDは見えるASCIIの1〜256文字、`patch`はplainなobject。外れればホストを呼ばずに400。
- **setupは要求ごと:** `writeRoute({ path, prepare, metrics? })`。`prepare`は`readRoute`の引数に`operationId`・`expectedVersion`・`patch`・`attempt`を足した値を受け、`compiled`・`action`・`protection`・主体・`load`・`commit`・`finalCheck`・`prior`・`visible`を必須とするsetupを返す（`inputDlp`・`dlp`・`refreshPrincipal`・`confirm`・`settled`は省略できる）。
- **受領と再生はfacadeが組む（ADR-041）:** `prior()`で決定の前に同じ操作を探し、同じ内容なら受領と、`enforceRead`で読み直した今の項目を返す。違う内容は409（`operation_conflict`）。`visible()`が`true`でなければ404。`visible()`は項目と応答の最終の検査の中で、ホストの`finalCheck`の前に尋ね、最終の検査を最後に保つ（INV-11、PR #90のレビュー）。項目を渡さず受領だけを返すときは、その後にもう1度尋ねる。決定（404）とvalidate（400）の拒否の後は、もう1度だけ探す。
- **commitの結果は閉じた形:** `committed`（受領付き）か、`COMMIT_REJECTIONS`の理由の`rejected`（`duplicate`は受領付き）。他の形と例外は`commit_unknown`（503）。
- **決め直しは`prepare`から:** 取引が`stale`か`denied`を返せば、1回目に限り`prepare`を`attempt: 2`で呼び直し、新しいsetupで初めから決める。2回目の`prepare`が`undefined`なら404（旧入口は401だった。認証はGatewayが済ませている）。
- **入力のDLPの400・503は`confirm`で決める:** `readRoute`の出力のDLPと同じく、`confirm`がちょうど`true`を返したときだけ。他は404。
- **Gatewayは読み終えない本文の答えで接続を閉じる:** ヘッダーでの415・400・413と、本文の413・400・締切の503に`Connection: close`（旧入口の規則。PR #22のレビュー）。
- **参照ホストの振り分け:** Gatewayの接頭辞の下は、すべての方式をGatewayへ送る（他の方式はGatewayの405）。旧入口は、チケットのPATCHにも答えない。本文の誤りはGatewayが答えるので、ホストのログに`bad_body`・`body_deadline`は残らない。

### RV-01で改めたこと（DOC-17 R-01・R-02、2026-12-19）

独立レビューのP1、R-01・R-02の直し（[RV-01の記録](../measurements/RV-01-write-oracles.md)）。決定（DOC-13の1〜6、DOC-15の案A）とstatusの集合は変えていない。答えの表の条件だけを改めた。

- **400と409も`confirm`で決める:** validateの拒否（400）、取引の`version_conflict`（409）と`invalid`（400）は、資源があることを告げる。入力のDLPと同じく、`confirm`がちょうど`true`を返したときだけ答え、他は404にする。`confirm`のないsetupでは、この3つはいつも404になる（決め直さない）。
- **確かめられない400・409は決め直す:** validateの拒否・`version_conflict`・`invalid`が確かめられないとき（決定の後に行が変わった、ホストが許さない）、1回目は`denied`と同じく`prepare`から決め直す。2回目も確かめられなければ404。したがって、2回目の答えの前にも行が変わったとき（同時更新が重なった、1回目が`stale`で2回目に行が変わった）は、正当な要求でも404になる（fail closedの代償。再確認のN-01）。
- **取引の順:** 参照ホスト（SQLite・PostgreSQLの参照）の取引は、epoch・行・権限を確かめてから、versionを比べ、業務の規則を当てる。行がなければ`denied`。

### RV-02で改めたこと（DOC-17 R-05、2026-12-20）

独立レビューのP1、R-05の直し（[RV-02の記録](../measurements/RV-02-upstream-stale.md)）。§5の「呼ぶ前の拒否」とS24を、G1-03cの実装が守っていなかった。`planAccess`は`STALE_CONTEXT`を、tenant・active・grantの検査より先に返す（contracts/11 §1.2の順）。G1-03cは`STALE_CONTEXT`を素通しにしたので、手元のepochが古いと、失効・別tenant・grantなしの主体でもupstreamを呼んだ（拒否は呼んだ後の`authorize`）。

- **呼ぶ前に主体を更新する:** upstreamを読込みにする`readRoute`は、`enforceRead`の前に1回計画する。`STALE_CONTEXT`なら、setupの`refreshPrincipal`で今の主体を得て、その実行（呼ぶ前の計画と`enforceRead`）はその主体で進める。
- **それでも`ok`でなければ呼ばない:** 呼ぶ前の計画は`ok`のときだけupstreamを呼ぶ。`refreshPrincipal`がない、`undefined`を返した、投げた、形が違う、更新した主体が拒まれる、のどれも、呼ばずに404（`settled`の`upstream`は`refused_before_call`、`planReasonCode`は計画の理由）。
- **要求のsignalの下で更新する:** 呼ぶ前の更新は、`enforceRead`の中の更新と同じく、signalが終わっていれば呼ばず、終われば待たない。そのとき`enforceRead`が読込みの前にsignalで実行を終える（締切は503）。更新の答えの読み出し（getterを含む）の例外も、更新できなかったのと同じ（再確認のM-01・M-02）。
- **`enforceRead`の1回の読み直しは変えていない:** 呼んでいる間にepochが動けば、最終の検査の`'stale'`で1回だけ読み直す（G04）。呼ぶ前の更新は、その1回とは別に、多くて1回である。
- statusの集合、公開の型、`ReadSetup`は変えていない。ホストのupstreamでない読込み（`load`が関数）は変えていない（呼ぶ前の計画がない。`STALE_CONTEXT`は今までどおり`enforceRead`が更新して決め直す）。

### RV-04で改めたこと（DOC-17 R-04、2026-12-20）

独立レビューのP2、R-04の直し（[RV-04の記録](../measurements/RV-04-upstream-mapper.md)）。§5の`toLoaded`（upstreamの値から`LoadedResource`を作るホストの関数）は、答えにある属性・fieldの値を、型が違っても（nullも）落とさずにそのまま渡す。落とすと、型違反（contracts/11 §1.1の`INVALID_INPUT`、projectionの`INVALID_SOURCE`。どちらも全体拒否）が欠落（条件が参照しなければ許可、fieldは配送しないだけ）に変わる。参照ホストの`upstreamTicketOf`をそう改め、facadeの`upstreamLoad`の文書に書いた。facadeのコードと公開の型は変えていない。

## 改め案（DOC-15、2026-12-19 PO決定）

§3の`writeRoute`の答えの表についての、このADRの改め案である（[DOC-15の記録](../measurements/DOC-15-patch-statuses.md)）。2026-12-19、POは(a)を案A（§3の文を改める）に決めた（「POに決めてほしいこと」7）。§3の文は、決定に合わせて改めた。決定（DOC-13の1〜6）とコード・契約・試験は変えていない。

### (a) PATCHの答えのstatus（決定: 案A）

§3は起案のとき「答えの表は参照ホストの今の規則（409・412・422・428・503）に合わせ」と書いた。この文には次の食い違いがあった。

- 5つのstatusは、Gatewayがhandlerに許す閉じた一覧（`ANSWER_STATUSES`: 200・201・400・403・404・409・412・422・428・503。ADR-059「G1-02bで具体化したこと」）から写したもので、参照ホストの今の規則ではない。参照ホストの旧入口のPATCHは、200・400・404・409・500・503で答え、412・422・428を使ったことがない。
- 412・428は`If-Match`の前提条件のstatusだが、ADR-059の改め（DOC-10 (b)）は「`If-Match`・`If-None-Match`はGatewayでは読まない（304・412をGatewayは作らない）。versionの照合は、今までどおり本文の`expectedVersion`で行う」と決めている。contracts/11 §4のPATCHも、本文の`operationId`・`expectedVersion`・`patch`で、誤りは409・403・404と重複キーの違う内容の拒否である。ADR-060は、contracts/11を変えないと決めた（Compatibility）。
- G1-03dの`writeRoute`は、参照ホストの今の規則（200・400・404・409・500・503）で実装した。旧入口のPATCHとの同値を試験で確かめた（G1-03dの記録§4.2）。

- **案A（提案、採用）: §3の文を、実装と参照ホストの規則に合わせて改める。**
  - §3の`writeRoute`の文を「答えの表は参照ホストの今の規則（200・400・404・409・500・503）に合わせる。versionの照合は本文の`expectedVersion`で、`If-Match`の前提条件（412・428）と422は使わない」とする。表は「G1-03dで実装したこと」とG1-03dの記録§3.4のとおり。
  - コード・契約・試験は変えない。
  - Gatewayの`ANSWER_STATUSES`は変えない（412・422・428はhandlerに許す一覧に残る。facadeが選ばないだけ）。
- **案B: `If-Match`の前提条件を入れる（v0.2）。**
  - PATCHに`If-Match`を求め（ないときは428）、`expectedVersion`の代わりかそれと並べて照合する（違えば412）。
  - contracts/11 §4・ADR-059の改め（DOC-10）・ADR-041（受領の内容の指紋）・参照ホスト・`writeRoute`・試験の差分が要る。v0.1（G1のGateまで。DOC-12）の範囲を越えるので、v0.2の候補にする。v0.1は案Aの文で出す。
- **案C: 文を改めず、食い違いを残余として書く。**
  - §3の文は残し、「G1-03dで実装したこと」の注記だけにする。決まったADRの文と実装が違うまま、G1のGateの報告に入る。

## Alternatives

- **層をGatewayのsubpath（`@accesskit/gateway/facade`）に置く:** パッケージは増えない。ただし、Gatewayのpackage.jsonに認可の部品のpeerが入り、`.`だけを使う利用者にも見える。DOC-10 (a)の「Gatewayは認可の部品に依存しない」と紛らわしい。
- **層を`@accesskit/enforcement`のsubpathに置く:** enforcementがGatewayの型に依存し、依存の向き（enforcement→core/port、01 §5）に反する。
- **印のないhandlerも残す（例: `unsafeRoute`）:** Gatewayの試験と稼働の確認には便利だが、段を忘れたrouteが登録できる。試験は`@accesskit/gateway/route`で印を付け、稼働の確認は`fixedRoute`で足りる。
- **印をGatewayのoptionで切り替える（`requireComposed: false`）:** 既定を安全にしても、切った設定が残りうる。提案しない。
- **upstreamを`node:http`の`request`で呼ぶ:** 展開を自分で選べるが、Node専用の型と実装が要り、境界の検査（DOMとNodeの型を出さない）に合わない。fetchでも、ヘッダーで拒否すれば読む前に止められる。
- **upstreamのbodyを`fetch`の`arrayBuffer()`で読む:** 上限の前に全体を読む。JWKSと同じstreamの読み方にする。
- **upstreamの前に拒否しない（`enforceRead`の認可だけ）:** 候補のgrantのない主体の要求でも、upstreamを呼ぶ。相手の負荷と、応答時間の差による推測（S24）が増える。
- **G1-03で一覧も移す:** 一覧のcursor・query・presenter（DOC-11）の答えの形をfacadeで決めることになり、G1のGateには要らない。v0.1の後にする。

## Security invariants

- INV-01・INV-17: Gatewayは印のあるrouteだけを受け、印はfacadeだけが付ける（境界の検査）。認証のないrouteは今までどおり作れない。
- INV-09・INV-10: 答えの本文は、`enforceRead`・`enforceWrite`が配送とした封印したbytesだけ。statusと`etag`はfacadeの表が決める。
- INV-11: 最終の検査はfacadeが必ず渡す。upstreamを呼んでいる間の失効は`'stale'`で、late resultは捨てる。
- INV-14: upstreamの結果・observe・指標に、URL・本文・エラーの文・IDを入れない。
- S13: upstreamの送り先は登録した名前だけ。URL・redirect・Host・proxyを呼出し側に委ねない。

## Compatibility

- `createGateway`は、印のないrouteを受けなくなる。Gatewayの試験は`@accesskit/gateway/route`で印を付ける。参照ホストのrouteはfacadeで作る。
- 新しいパッケージ`@accesskit/facade`と、Gatewayのsubpath 2つ（`./route`・`./upstream`）。外部の依存は増えない（fetchはホストが渡す）。
- contracts/11は変えない。参照ホストのチケットのGETの答えは、G1-02dと同じにする（試験で確かめる）。
- 一覧・receipt・PAPは、v0.1では旧入口のまま。

## Verification evidence

- G1-03a: Node 26のfetchの振る舞いの調査と、今のコードの事実（[記録](../measurements/G1-03a-upstream-survey.md)）。
- G1-03b: `@accesskit/gateway/upstream`（§4）。loopbackのHTTPとNode 26のfetchで試験19件、欠陥注入32/32（[記録](../measurements/G1-03b-upstream.md)）。
- G1-03c: `@accesskit/facade`（§3・§5）、Gatewayの印（§2）と`gateway_answer`（§6）、参照ホストのチケットのGETとupstreamの型（§7）。試験はGateway 6件・facade 20件・参照ホスト8件、欠陥注入36/36（[記録](../measurements/G1-03c-facade.md)）。
- G1-03d: `writeRoute`（§3）と参照ホストのチケットのPATCH（§7）。試験はfacade 12件・参照ホスト2件（旧入口のPATCHとの同値）、欠陥注入34/34（同値3件）（[記録](../measurements/G1-03d-write-route.md)）。

## Rollback

- facadeとGatewayの印・upstreamのsubpathを外し、参照ホストのhandlerが`enforceRead`を呼ぶG1-02dの形に戻す。データ・契約の変更はない。

## POに決めてほしいこと

2026-12-18のPO決定（DOC-13）: 提案どおりacceptedにした。1〜6はすべて提案どおり。
2026-12-19のPO決定（DOC-15）: 7は案A（§3の文を参照ホストの規則に改める）にした。

1. **層の置き場所:** 新しい製品パッケージ`@accesskit/facade`にするか（§1。他の案はGatewayのsubpath）。
2. **印:** Gatewayは印のあるrouteだけを受け、印のないhandlerは残さないか。印を付ける`@accesskit/gateway/route`のimportを、facadeとGatewayの試験だけに限るか（§2）。
3. **upstreamの呼出し:** `@accesskit/gateway/upstream`に置き、v0.1では読取り（GET）だけにするか。名前解決の結果の検査は配置の要件のままにするか（§4）。
4. **upstreamの前の拒否:** `planAccess`が`deny`なら、upstreamを呼ばずに404にするか（§5）。
5. **移すroute:** G1-03で、チケットのGET・upstreamの型・PATCHを移し、一覧・receipt・PAPはv0.1では旧入口に残すか（§7）。
6. **deltaの分け方:** G1-03b〜eの分け方でよいか（§7）。
7. **PATCHの答えのstatus（DOC-15、改め案(a)）:** 案A（§3の文を参照ホストの規則200・400・404・409・500・503に改める。提案）・案B（`If-Match`の前提条件をv0.2で入れる。v0.1は案Aの文）・案C（文を改めず残余に書く）のどれにするか。PO決定: 案A。
