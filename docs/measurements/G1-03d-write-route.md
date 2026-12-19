# G1-03d | `@accesskit/facade`の`writeRoute`と、参照ホストのチケットのPATCH

- 実施日: 2026-12-19 JST
- ブランチ: `g1/03d-write-route`（main `3a020b3`の上）
- 位置付け: G1-03（Gatewayの非同期の境界）の4つ目。ADR-060 §3の`writeRoute`と§7のPATCH（DOC-13でaccepted）の実装
- 受入（このdeltaの範囲）: DOC-10 (a)のwrite（Gatewayの`.`は認可の部品に依存しないまま、PATCHの段はfacadeが組む）、DOC-10 (b)（200の`etag`は応答の再認可の証跡のversion）
- 関係: ADR-060と「G1-03dで実装したこと」、ADR-040（守られた書込み）、ADR-041（操作の受領と再生）、ADR-050（入力・出力のDLP）、ADR-059（Gateway）、contracts/11 §4、G1-03c（`readRoute`）、12 INV-09〜INV-11・INV-13・INV-15
- 環境: Node v26.13.0 / darwin-arm64（同梱のundici 8.12.2）、pnpm 12.23.0、TypeScript 6.0.3、hono 4.13.23

## 1. 問題

G1-03cで、チケットのGETはfacadeの`readRoute`がGatewayに組むようになった。PATCHは、まだ旧入口（node:http）とセッションのtokenで、`enforceWrite`を組み、操作の受領を探し、答えのstatusを決めていたのは参照ホストのhandlerだった。ADR-060 §3は`writeRoute`を`enforceWrite`で組み、答えを閉じた表で決めると決め、§7はPATCHをG1-03で移すと決めた。

## 2. 変更範囲

| ファイル | 中身 |
|---|---|
| `packages/facade/src/write.ts`（新規） | `writeRoute`・`COMMIT_REJECTIONS`と型（§3.1〜§3.4） |
| `packages/facade/src/index.ts`、`src/fixed.ts`、`package.json` | `writeRoute`の公開、`isJsonValue`をpackageの中で共有、description |
| `packages/facade/test/write.test.mjs`（新規） | 試験12件（§4.1） |
| `packages/gateway/src/index.ts` | 本文を読み終えずに答えるとき（ヘッダーでの415・400・413、本文の413・400、本文を読む間の締切の503）は`Connection: close`（§3.5） |
| `examples/reference-host/src/host.mjs` | チケットのPATCHを`writeRoute`に置き換え（`prepareWrite`）、Gatewayの接頭辞の下はすべての方式をGatewayへ振り分け、旧入口ではチケットのPATCHに答えない（§3.6） |
| `examples/reference-host/test/gateway-write.test.mjs`（新規） | 旧入口のPATCHとの同値の試験2件（§4.2） |
| `examples/reference-host/test/idp.mjs`、`write.test.mjs`、`operation.test.mjs`、`audit.test.mjs`、`dlp.test.mjs` | チケットのPATCHはBearer（JWT）で送る。Gatewayに移って変わった答えとログに合わせた（§3.7）。`write.test.mjs`に、旧入口の本文の検査の試験1件（§5.3） |
| `packages/facade/test/read.test.mjs` | 公開の面に`writeRoute`・`COMMIT_REJECTIONS` |
| `scripts/package-check.mjs`、`test/consumer/app.mjs`、`test/consumer/gateway.ts` | facadeの束に`writeRoute`、消費者の検査（§6） |
| `scripts/faults/G1-03d.mjs`（新規）、`scripts/faults/G1-02b.mjs`、`scripts/faults/G1-02d.mjs`、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（§5）。G1-02bの3件とG1-02dの2件は置換の元の文を新しいコードに合わせた（§5.3） |
| `docs/adr/ADR-060-composed-routes-and-upstream.md`、`docs/adr/README.md` | 「G1-03dで実装したこと」、Verification evidence、060の行の証跡 |

## 3. 実装

### 3.1 `writeRoute`（ADR-060 §3）

`writeRoute({ path, prepare, metrics? })`は、`body: 'json'`のPATCHのrouteを作り、印を付ける。本文はGatewayのstrict JSON（1 MiB・深さ16・node 10,000、重複キーは400）を通った値である。

- **本文（contracts/11 §4）:** plainなobjectで、項目は`operationId`・`expectedVersion`・`patch`のちょうど3つ。2つのIDは見えるASCII（`0x21`〜`0x7e`）の1〜256文字、`patch`はplainなobject。外れれば、ホストを呼ばずに400（`bad_request`）。256文字を超えるpathのIDは、呼ばずに404。
- **`prepare`:** 要求ごとに、凍結した`{ principal, id, operationId, expectedVersion, patch, signal, correlationId, attempt }`を受ける。返すsetupは、`compiled`・`action`・`protection`（読取りのprofile。応答と再生の項目に使う）・主体のsnapshotとepoch・`load`・`commit`・`finalCheck`・`prior`・`visible`が必須で、`inputDlp`・`dlp`・`refreshPrincipal`・`confirm`・`settled`は省略できる。`undefined`は404、投げる・必須の関数がないsetupは500。
- **手順:** `prior()`（同じ操作の受領）→ なければ`enforceWrite`（`load`の値の`resource`で決め、`commit`にはvalidateを通った変更だけ、応答は`respond`で再認可して封印）→ 答え。

### 3.2 操作の受領と再生（ADR-041、I07）

- **`prior()`:** 主体の、同じ`operationId`の受領。`{ status: 'replay', receipt }`（同じ内容）か`{ status: 'conflict' }`（違う内容）か`undefined`。他の形はホストの誤りで500。決定の前に探す。
- **再生:** `visible()`（今、主体に受領を見せてよいか）が`true`でなければ404。違う内容は409（`operation_conflict`）。同じ内容は、項目を`enforceRead`で今の主体（`refreshPrincipal`があればその値）として読み直し、200の`{"receipt":…,"item":…}`と項目の`etag`。項目を渡せなければ`{"receipt":…}`だけで、`etag`はない。
- **最終の検査は最後（INV-11、PR #90のレビュー）:** 受領を見せてよいか（`visible()`）は、項目の最終の検査の中で、ホストの`finalCheck`の前に尋ねる。`true`でなければホストの最終の検査を呼ばずに項目を渡さず、答えは404。commitの応答も同じ。項目を渡さないとき（最終の検査まで届かなかった、または最終の検査が拒んだ）は、受領だけを返す前に、runの後でもう1度尋ねる（例: ホストの最終の検査の間に主体が無効になった）。こうして、非同期の`visible()`の間に主体・policy・versionが変わっても、その後の最終の検査が見つける。
- **後からの受領:** 決定（404）とvalidate（400）の拒否は、最初の検索の後に同じ操作の別の要求がcommitした結果かもしれない。`prior()`をもう1度だけ呼び、あれば再生する。
- **commitの中の重複:** ホストの取引が`duplicate`（受領付き）を返せば、その受領を再生する。

### 3.3 commitの結果（ADR-040）

ホストの`commit`は、`{ status: 'committed', after, receipt }`か`{ status: 'rejected', reason }`を返す。`reason`は`COMMIT_REJECTIONS`（`duplicate`・`operation_conflict`・`version_conflict`・`invalid`・`denied`・`stale`・`busy`）だけで、`duplicate`は受領を持つ。他の形・投げた例外は、`enforceWrite`の`commit_unknown`（503）になる。

`stale`と`denied`（取引の中の再確認で、epoch・policy・権限が決定の後に変わった）は、1回目なら`prepare`を`attempt: 2`でもう1度呼び、新しいsetupで初めから決め直す。古い決定でcommitしない。2回目の`prepare`が`undefined`なら404。

### 3.4 答えの表

| 結果 | 答え |
|---|---|
| committed、`visible()`が`true`でない（応答の最終の検査の中で、ホストの`finalCheck`の前に尋ねる） | 404（commitは残る。ADR-041 §4） |
| committed、応答を渡せた | 200 `{"receipt":…,"item":…}`、`etag`は`evidence.response.decision.resourceVersion`（ないときは500） |
| committed、応答を渡せない（最終の検査・出力のDLP） | 200 `{"receipt":…}`、`etag`なし |
| rejected `duplicate` | 受領の再生（§3.2） |
| rejected `operation_conflict` | `visible()`なら409（`operation_conflict`）、でなければ404 |
| rejected `version_conflict` | 409（`version_conflict`） |
| rejected `invalid` | 400 |
| rejected `denied`（2回目） | 404 |
| rejected `stale`（2回目）・`busy` | 503 |
| commit_unknown | 503 |
| refused `validate` | 400（後からの受領を探す） |
| refused `load`の`HOST_ERROR` | 500 |
| refused `dlp_input`、`confirm`がちょうど`true`でない | 404 |
| refused `commit`の段、`DEADLINE_EXCEEDED`・`ABORTED`、入力のDLPが動かない | 503 |
| refused `dlp_input`（内容の拒否） | 400（後からの受領を探す） |
| 他のrefused | 404（後からの受領を探す） |

**ADR-060 §3との違い:** §3は答えの表を「参照ホストの今の規則（409・412・422・428・503）に合わせ」と書いた。この5つはGatewayの`ANSWER_STATUSES`から写したもので、参照ホストの今の規則は200・400・404・409・500・503であり、`If-Match`を持たない（期待するversionは本文の`expectedVersion`）。contracts/11 §4（PATCHは`operationId`・`expectedVersion`・`patch`を受け、受領と再認可したDTOを返す。誤りは409・403・404、重複キーの違う内容の拒否）は、ADR-060で変えないと決めている。そこで`writeRoute`は参照ホストの今の規則に合わせ、412・422・428を使わない。（追記: DOC-15で、POは§3の文をこの規則に改める案Aに決めた。2026-12-19）

`settled`は、答えのstatus・各回の結果と証跡（`runs`）・再生の結果・受領を見せなかったこと（`withheld`）を、答えの後にホストへ渡す（本文・値・IDなし）。投げても答えは変わらない。

### 3.5 Gateway: 読み終えない本文と接続

旧入口は、本文を読み終えずに答えるとき（413、本文を読む間の締切の503）に`Connection: close`を送り、残りの本文を読まない・待たない（PR #22のレビュー）。PATCHがGatewayに移ると、Gatewayの503は`keep-alive`のままで、残りの本文の到着を待つ接続が残った（Honoのnode-serverは、読まれない本文を500 msまで読み捨ててから接続を壊す）。Gatewayの`failure`に`Connection: close`を足したのは、本文を読み終えていないかもしれない答え: ヘッダーでの415（`Content-Encoding`・`Content-Type`）・400（本文のないrouteの本文、数字でない`Content-Length`）・413（宣言）と、本文の413・400・締切の503。

### 3.6 参照ホスト

- **`prepareWrite`:** `updateItem`と`answerFromReceipt`の手順を`prepare`に移した。`setupBase`（policy・profile・主体のsnapshotとepoch・`refreshPrincipal`）に、書込みの`action`、型の入力と出力のDLP、`load`、`commit`（`resource.update`に、取引の中の再確認と操作の指紋を渡す。`conflict`は`version_conflict`）、`finalCheck`、`prior`（`store.findReceipt`。指紋と目的が同じなら再生、違えば衝突）、`visible`（`receiptVisible`）、`confirm`（`disclosableNow`）、`settled`（各回のログ、再生のログ、I1-08cのshadowの差）を足す。2回目の`prepare`は、主体をディレクトリから読み直す（`caller.refresh()`）。
- **振り分け:** Gatewayの接頭辞（`/v1/tickets/`とupstream型）の下は、GETだけでなくすべての方式をGatewayへ送る。他の方式はGatewayの405（`Allow: GET, PATCH`）。旧入口は、チケットの型のPATCHにも答えない（GETと同じ404）。
- **一覧・受領（`/v1/operations/:id`）・PAP・他の型（projects）のPATCH:** 旧入口に残す（ADR-060 §7）。旧入口の`updateItem`と`answerFromReceipt`は、他の型のために残る。

### 3.7 Gatewayに移って変わったこと

PATCHの本文・status・`etag`は、旧入口と同じである（§4.2の同値の試験）。次は変わった。

- **認証:** チケットのPATCHは、Gatewayの認証（Bearer、JWT）だけ。セッションのtokenは401。
- **2回目の決定で主体がいない:** 旧入口は401、Gatewayの`writeRoute`は404（`prepare`の`undefined`。`no_principal`をログする）。認証はGatewayが済ませた後なので、401を答える口がない。
- **本文の誤り:** Gatewayの段で答える（415・413・400・503）。ホストのhandlerは呼ばれないので、ホストのログに`bad_body`・`body_deadline`は残らない（Gatewayの`gateway_answer`で数える）。
- **policyがない:** `setupBase`が`undefined`を返し、受領を探す前に404。
- **入力のDLPの確認が締切を超える:** 旧入口は404、Gatewayは要求の締切の503（ADR-059 §4。GETと同じ）。

## 4. 試験

### 4.1 facade（`packages/facade/test/write.test.mjs`、12件）

- 公開の面: `writeRoute`・`COMMIT_REJECTIONS`（凍結）、routeの方式・path・`body: 'json'`・凍結。
- committed: 200の受領と再認可した項目（`internalNote`はあり、hard-prohibitedの`secretKey`はない）、`etag`は応答のversion（`"8"`）、commitに渡るのはvalidateを通った変更・決定のversion・epochだけ、`prepare`の引数は凍結、`settled`の値に本文の値がない。最終の検査が拒めば受領だけ。
- INV-11（PR #90のレビュー）: commitと再生の両方で、呼出しの順は`visible` → `finalCheck`で、最終の検査が最後。`visible()`の間に決定が古くなれば、その後の最終の検査が見つけ、項目を渡さず受領だけ。見せられなければ、ホストの最終の検査を呼ばずに404。ホストの最終の検査の間に主体が去って項目を渡さなければ、可視性を尋ね直して404。
- 本文: 15通りの外れた形はホストを呼ばずに400。Gatewayの415と重複キーの400が先。256文字のIDは通り、257文字のpathのIDは404。認証なしは401。
- `prepare`: `undefined`は404、投げれば500（理由は出ない）、必須の関数・`action`・`protection`がないsetupと、関数でない省略可能な項目は500で、commitしない。
- 再生: 同じ内容は受領と今の項目（`etag` `"9"`、commitなし、`visible`は2回）、項目を渡せなければ受領だけ、違う内容は409で読まない、見せられなければ404（どちらも）、読んだ後に見せられなくなれば404、読み直した主体がいなければ404、`prior`の外れた形5通りは500。
- commitの拒否: 6つの理由の答えとcommitの回数（`denied`・`stale`は2回、`prepare`は`attempt` 1・2）、`operation_conflict`で見せられなければ404、`duplicate`は再生、`stale`の後の2回目でcommit、2回目の`prepare`が`undefined`なら404。
- committedで見せられなければ404（commitは残る）。commitの外れた形7通りと例外は503（`commit_unknown`、理由は出ない）。
- 拒否: 決定にない項目は400、grantなしは404（`authorize`）、行がなければ404、`load`の例外は500、拒否の後の受領は再生（`late`）。
- 入力のDLP: 内容の拒否は`confirm`がちょうど`true`のときだけ400、DLPが動かなければ503。`confirm`がない・`true`でない・投げれば404。commitしない。`confirm`は決定のversion・epoch・signalを受ける。
- 要求のabortは503でcommitしない。`settled`が投げても200。`metrics`に段の数が届く。
- 引数: 11通りの`TypeError`。印のあるrouteは`createGateway`に通り、その展開は通らない。

### 4.2 参照ホスト（`examples/reference-host/test/gateway-write.test.mjs`、2件）

同じデータベースの2つの写しに、2つのホストを立てる。一方はチケットをGateway（`/v1/tickets`、JWT）に、もう一方は同じ型を旧入口（`/v1/direct-tickets`、セッション）に置く。時計は同じ値に固定する。

- **同値:** 同じ順の20の要求（committed・再生・`operation_conflict`・`version_conflict`・決定にない項目・不正な値・restricted・ない行・他のtenant・従業員・監査役・サービス・membershipの切れた主体・他のtenantの管理者・本文の外れた形・重複キー）の答えが、status・`content-type`・`cache-control`・`x-content-type-options`・`etag`・本文（200はbytes、他は`correlationId`を除く）で同じ。200・400・404・409を通る。その後の受領（`/v1/operations/:id`、旧入口）とGETも同じ。
- **入口:** セッションのtokenのPATCHは401（`WWW-Authenticate: Bearer`）、PUT・POST・DELETEは405（`Allow: GET, PATCH`）、一覧は旧入口のまま200。

既存の試験（`write.test.mjs`・`operation.test.mjs`・`audit.test.mjs`・`dlp.test.mjs`・`shadow.test.mjs`）は、チケットのPATCHをJWTで送るようにして、同じ期待で通る。期待を変えたのは§3.7の2件（本文の締切で`body_deadline`のログがない、入力のDLPの確認の締切が503）だけ。旧入口の本文の検査（ホスト自身のstrict JSON、深さ16）は、チケットのPATCHが通らなくなったので、同じ型を旧入口の`/v1/direct-tickets`に置いて試験する（`write.test.mjs`に1件。§5.3）。参照ホストの試験は190/190。

## 5. 欠陥注入

### 5.1 G1-03d（`node scripts/fault-injection.mjs G1-03d --allow-dirty --json <file>`）

- 追記（DOC-17、2026-12-19）: 結果の欄の検出した段は、最初の版ではすべて`undefined`と書いていた（結果のJSONの項目名を取り違えた。独立レビューのR-14の4）。G1-03eの再実行（同じコード、34/34を検出）の`stage`で書き直した。

baselineはpassした（build・facade.test・host.test）。37件のうち、同値でない34件すべてを検出し、同値の3件は検出されなかった（PR #90のレビューの2つの修正の後。§5.4）。

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | 本文の余分な項目を通す | 検出（facade.test） |
| 2 | operationIdの形を確かめない | 検出（facade.test） |
| 3 | patchが物でなくても通す | 検出（facade.test） |
| 4 | prepareの必須の関数を確かめない | 検出（facade.test） |
| 5 | prepareの例外を404にする | 検出（facade.test） |
| 6 | 先に操作を探さない | 検出（facade.test） |
| 7 | 異なる内容の同じ操作を再生する | 検出（facade.test） |
| 8 | 再生で受領を見せてよいか確かめない | 検出（facade.test） |
| 9 | 再生の項目を読んだ後に見せてよいか確かめ直さない | 検出（facade.test） |
| 10 | 再生で項目を渡さないとき受領の可視性を尋ね直さない | 検出（facade.test） |
| 11 | 再生の項目の最終の検査の後に受領の可視性を尋ねる | 検出（facade.test） |
| 12 | 再生の項目を再認可せずに返す | 検出（facade.test） |
| 13 | 拒否の後に操作を探し直さない | 検出（facade.test） |
| 14 | 重複の受領を再生せず200の受領だけにする | 検出（facade.test） |
| 15 | commitの結果の形を確かめない | 検出（facade.test） |
| 16 | 受領のないcommittedを受ける | 検出（facade.test） |
| 17 | commit後に受領を見せてよいか確かめない | 検出（facade.test） |
| 18 | 応答を渡さないとき受領の可視性を尋ね直さない | 検出（facade.test） |
| 19 | 応答の最終の検査の後に受領の可視性を尋ねる | 検出（facade.test） |
| 20 | 応答のETagを決定でなく読んだ版にする | 検出（facade.test） |
| 21 | staleで決め直さない | 検出（facade.test） |
| 22 | 決め直しで古い準備を使う | 検出（host.test） |
| 23 | operation_conflictを見せてよいか確かめない | 検出（facade.test） |
| 24 | version_conflictを404にする | 検出（facade.test） |
| 25 | commit_unknownを404にする | 検出（facade.test） |
| 26 | 入力DLPの拒否を確かめずに400にする | 検出（facade.test） |
| 27 | confirmのtrue以外の値を認める | 検出（facade.test） |
| 28 | validateの拒否を404にする | 検出（facade.test） |
| 29 | 本文の期限切れで接続を閉じない | 検出（host.test） |
| 30 | チケットのPATCHをGatewayに置かない | 検出（host.test） |
| 31 | 旧入口もチケットのPATCHに答える | 同値（検出されない） |
| 32 | 決め直しで主体を読み直さない | 同値（検出されない） |
| 33 | 操作の指紋で内容を比べない | 検出（host.test） |
| 34 | 取引の再確認で方針の版を確かめない | 検出（host.test） |
| 35 | 取引の再確認で項目を確かめない | 同値（検出されない） |
| 36 | 受領の可視性を確かめない | 検出（host.test） |
| 37 | 入力DLPを渡さない | 検出（host.test） |

同値の3件の理由（一覧の`equivalent`）:

- #31: 振り分けが`/v1/tickets/`で始まる要求をすべての方式でGatewayへ送るので、旧入口のこの行には届かない（防御の二重化。G1-02dのGETと同じ）。
- #32: 2回目のsetupの期待するepochはディレクトリの今の値（`epochOf`）なので、古いsnapshotは`enforceWrite`の認可で`STALE_CONTEXT`になり、`refreshPrincipal`で読み直される。主体がいなければ、その読み直しで拒否され、答えは同じ404（ログが`no_principal`でなく`refused`になるだけ）。
- #35: 取引の再確認は、同じepoch（違えば`stale`）・同じ行のversion（違えば`conflict`）・同じpolicy（`samePolicy`）のときだけ認可に届く。決定は最初の決定と同じで、変更はその項目でvalidateを通っている（防御の二重化。ADR-040）。

### 5.2 1回目と2回目の実行で分かったこと

- 1回目: #2「operationIdの形を確かめない」の置換（`typeof`の検査も外した）は、型の絞り込みがなくなってbuildが失敗した（runnerは止まる）。`OPAQUE`の検査だけを外す置換に直した。
- 2回目: 30/33を検出し、3件（今の表の#31・#32・#35）を見逃した。どれも他の検査が先に止めるので届かない行で、コードと試験は変えず、理由を書いて同値にした。そのうえで全件を回し直した（上の表）。

### 5.3 前のdeltaの一覧

このdeltaで変わったコードを置換するG1-02b・G1-02dの一覧と、参照ホストのPATCHを試験の段で通るD2-03c・G1-03cを回し直した。

- **G1-02b:** 3件（`Content-Encoding`、本文のないrouteの本文、宣言の`Content-Length`）の置換の元の文を、`failure(…, CLOSE)`に合わせた。35/35を検出、baselineはpass。
- **G1-02d:** 2件（「GatewayへのGETを振り分けない」「振り分けず、旧入口もチケットのGETに答える」）の置換の元の文を、方式を見ない振り分けに合わせた。1回目は13/15で、「本文の深さの上限を1つ緩める」「本文をJSON.parseだけで読む」を見逃した。ホスト自身の本文の読取りを、チケットのPATCHが通らなくなったためである（旧入口の他の型のPATCHとPAPは、まだ使う）。旧入口に置いたチケットの型で、重複キー・深さ17・深さ16を確かめる試験を`write.test.mjs`に足し、回し直して15/15を検出、同値の1件は検出されなかった（G1-02dの記録と同じ）。
- **D2-03c:** 8/8を検出。
- **G1-03c:** 1回目と2回目はbaselineで止まった。1回目は`read.test.mjs`の公開の面の一覧に`writeRoute`・`COMMIT_REJECTIONS`がなかった（一覧を直した）。2回目は`check-boundaries`が、`write.ts`の型`WriteReplay['from']`の`from'`をimportの`from '…'`と読んだ（引数の型を`'prior' | 'commit' | 'late'`と書き直した。`write.ts`の他は変えていない）。3回目は36/36を検出。G1-03dの一覧の置換は、この書き直しの後も一度ずつ当たる（`test/scripts/fault-injection.test.mjs`）。

### 5.4 PR #90のレビュー（INV-11）

Codexのレビュー（P1）: commitと再生で、`visible()`を`enforceWrite`・`enforceRead`の最終の検査の後に待っていた。非同期の`visible()`の間に主体・policy・versionが変わっても、項目は古い決定のまま渡る。`visible()`を最終の検査の中で、ホストの`finalCheck`の前に尋ねるように直した（§3.2）。試験を1件足し（§4.1）、欠陥を2件（「再生の項目の最終の検査の後に受領の可視性を尋ねる」「応答の最終の検査の後に受領の可視性を尋ねる」）足した。`visible`の2件は置換の元の文を新しいコードに合わせた。
2つ目のレビュー（P1）: 最終の検査が項目を渡さなかったとき（例: ホストの最終の検査の間に主体が無効になった）、`shown`はその前の答えのままで、受領だけを200で返していた（旧入口の`answerFromReceipt`は、読取りの後に可視性を確かめ直していた）。項目を渡さないときは、run（commitの応答・再生の読取り）の後に`visible()`を尋ね直すようにした（§3.2）。試験を足し（§4.1の同じ試験）、欠陥を2件（「再生で項目を渡さないとき受領の可視性を尋ね直さない」「応答を渡さないとき受領の可視性を尋ね直さない」）足した。回し直した結果が上の表である。

## 6. その他の検証

| コマンド | 結果 |
|---|---|
| `pnpm test` | 731/731 pass（typecheck、生成物の検査、`check:boundaries`、欠陥注入の一覧の試験を含む。G1-03cの後は716） |
| `pnpm package:check` | exit 0、failuresなし |
| tarball | `@accesskit/gateway`: 16ファイル、24,861 B（G1-03cで24,708 B）。`@accesskit/facade`: 10ファイル、11,567 B（G1-03cで8ファイル、6,926 B） |
| 束（neutral platform） | facadeの束（`readRoute`・`writeRoute`・`upstreamLoad`・`fixedRoute`）は47,625 B、gzip 13,855 B、module 25（G1-03cで34,583 B、module 22）。中身はfacade・Gatewayの`dist/mark.js`・enforcement・protector-json・coreだけで、Honoを含まない。`createGateway`の束は33,475 B（gzip 13,057 B。G1-03cで33,410 B） |
| 消費者 | `test/consumer/app.mjs`: facadeの公開の面に`writeRoute`・`COMMIT_REJECTIONS`、`writeRoute`のPATCHを通したGatewayの200・受領・`ETag`・commitの回数、`Allow: GET, PATCH`。`test/consumer/gateway.ts`の型検査: `writeRoute`・`WriteRequest`・`WriteSetup`・`WriteCommit`・`WriteOutcome`・`CommitRejection`・`PriorOperation`、受領のない`duplicate`と`visible`のないsetupは型の誤り |
| `pnpm audit` | No known vulnerabilities found |
| `git diff --check` | 問題なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | 29件OK |

PostgreSQLの試験（`pnpm run test:postgres`）と、PostgreSQLを使う欠陥注入の一覧（I3-03aなど）は実行していない。このdeltaは、PostgreSQLを使う部品を変えていない。

## 7. 依存差分

なし。外部の依存も、workspaceの依存も増えない（`pnpm-lock.yaml`は変わらない）。

## 8. 安全上の残余リスク

- **ホストの`commit`の中の再確認:** epoch・policy・権限・期待するversionを取引の中で確かめるのは、ホストの`commit`である（ADR-040）。facadeが確かめるのは、commitに渡す変更がvalidateを通ったものだけであることと、commitの結果の形である。
- **受領の内容の比較:** 同じ操作の内容が同じか（指紋）を決めるのは、ホストの`prior`と取引である。
- **`visible`と`confirm`:** 受領を見せてよいか、入力のDLPの拒否を400・503にしてよいかは、ホストの関数に従う。facadeは、ちょうど`true`のときだけ見せる・400・503にする。
- **2回目の決定の後の主体:** 2回目の`prepare`で主体がいなければ404にするが、認証はGatewayが要求の始めに済ませている。要求の間に失効した主体は、この404か取引の再確認で止まる。
- **412・422・428を使わない:** `If-Match`の前提条件はv0.1の契約にない（contracts/11 §4）。導入するなら、契約とADRの差分が要る。

## 9. 次

- G1-03e: G1のGateの報告（G01〜G06）とSBOMの作り直し。
- G1-01e: JWKSの取得で`Accept-Encoding: identity`を送り、identityだけを受ける（DOC-14の案A）。
