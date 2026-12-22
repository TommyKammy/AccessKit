# ADR-059 | Honoによる限定APIのGateway（固定のroute、上限つきのHTTP、Honoの型は外に出さない）

- Status: accepted（DOC-08、2026-12-17 PO決定。提案どおり: 置き場所は新しいパッケージ`@accesskit/gateway`でHonoの型は出さない、製品パッケージは`@hono/node-server`に依存しない、hono 4.13.23で始め5.xは後で見直す、重複キーは参照ホストの検査をパッケージに上げる）。起案: G1-02a、2026-12-17。DOC-10の改め案は2026-12-18 PO決定（提案どおり: (a) 段の合成はG1-03の層で必ず行いGatewayは境界に限る、(b) 200・201の答えに閉じた`etag`、(c) `@accesskit/gateway/json`でJSONの検査を出す、(d) エラーの`code`を参照ホストに揃える）。実装はG1-02e（(a)はG1-03）。G1-02dで、参照ホストのチケットのGETをGateway経由にした
- Date: 2026-12-17
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係:
  - 05 §1（Gatewayは限定APIのFacade、HTTP / transport）
  - 02の表（HTTP: Hono。Node用adapterも別途SBOM。汎用proxyにはしない）
  - 06 S12・S13・S20
  - 受入G03・G05・G06（G04はG1-03）
  - ADR-019（依存の導入）、ADR-058（identity）、ADR-018（MetricsPort）、ADR-002（純粋coreとadapter）
  - 12 INV-01・INV-14・INV-17

## Context

G1は限定APIのGatewayである（05 §1）。G1-01で、Bearer token（JWT）の検証とJWKSの取得（`@accesskit/identity-jose`）を作った。G1-02は、そのtokenを受けるHTTPの入口であり、受入は3つある。

- **G03:** 実chunkの累積、上限の境界、fatalなUTF-8のdecode、後始末。
- **G05:** 未登録のrouteと直接の経路を通さない。許可した送り先だけ。
- **G06:** stream・添付・未知の形式を素通ししない。

05 §1の要求は次のとおり。

- **Honoを使う:** Honoの固定のrouteとmiddlewareを使う。任意のURLを透過して中継する仕組みは作らない。
- **routeの必須の段:** 各routeで、認証、resource・actionの認可、入力のSchemaとDLP、upstreamの呼出し、出力のSchema・投影・DLP、最終のepochの検査を必須にする。
- **既定はdeny:** 未登録のroute・methodは404・405にする。
- **応答:** ヘッダー・status・メタデータもallow-listにする。応答の全体をbufferして検査し、Content-Lengthを計算し直す。content encodingは、初期はidentityだけにする。
- **上限:** requestもresponseも、実chunkのbytes、chunkの処理数、締切、同時数で制限する。
- **本文の解釈:**
  - UTF-8はfatalでdecodeし、上限を超えたらreaderをcancelする。
  - Content-Typeは登録した値だけ。JSONはstrictに解釈し、重複キーは境界で拒否する。
  - G1で対応parserを採用・固定する。重複キーを拒否できないrouteは未対応にする。
- **委ねないもの:** 外部のURL、redirect、proxyの設定、Hostヘッダーを利用者に委ねない。

G1-02aで、hono 4.13.23と@hono/node-server 2.1.11（14日ルールを満たす最新の版）を調べた（[記録](../measurements/G1-02a-hono-dependency.md)）。

- **依存:** どちらもMIT、依存0。保守者は同じ1人。この2つの版に効く既知のadvisoryはない。
- **advisoryの多さ:** honoには2026年に53件ある。多いのはJSX・`serveStatic`・cookie・adapter・`parseBody`・JWT・CORS・`mount()`・`bodyLimit`である。G0-02も「middleware迂回系のadvisoryが多数」と記録した。
- **Honoの振る舞いで要求に足りない点（4.13.23のソース）:**
  - pathを寛容にdecodeする。
  - methodが合わないとき、405でなく404を返す。
  - `HEAD`を`GET`として処理し、`GET`のhandlerを実行する。
  - 既定のエラー処理は`console.error`と、textの500である。
  - 本文の読取り（`c.req.json()`など）に上限がない。
- **メジャー版:** Honoは2026-12-08にメジャー版5.0.0を出したばかりで、まだ14日を満たさない。
- **重複キー:** 参照ホストには、重複キーの検査（`hasDuplicateKeys`）がすでにある。

## Decision

### 1. 置き場所は新しい製品パッケージ`@accesskit/gateway`、Honoの型は外に出さない

- 依存は`hono`の正確な版と、`@accesskit/identity-jose`（`workspace:*`。検証の結果の型と、その結果から401・503への写像のため）だけにする。
- 公開するのは、Web標準の形だけにする。
  - `createGateway(options)`が`{ fetch(request: Request): Promise<Response> }`を返す。
  - `Hono`・`Context`・middlewareの型は公開しない。
  - これで、Honoを他の実装へ差し替えても、ホストのコードは変わらない（単独の保守者・advisoryの多さへの備え）。
- Node用のadapter（`@hono/node-server`）には、製品パッケージは依存しない。
  - Nodeでの受け方はホストが決める。参照ホストと試験は2.1.11を使う（§8、「POに決めてほしいこと」2）。

### 2. 使うHonoの機能を限る

使う:
- `new Hono({ strict: true, getPath })`（`getPath`は§3の自前のもの）。
- 登録したmethodとpathでの`app.on(...)`。pathは固定の段と名前つきの段だけ。
- `notFound`・`onError`の置き換え。
- `c.req.raw`（`Request`そのもの）、`c.req.param()`。

使わない:
- Honoのmiddleware（`bodyLimit`・`cors`・`jwt`・`bearerAuth`・`csrf`・`cache`・`ipRestriction`など）。
- `mount()`・`route()`での入れ子、`serveStatic`・`toSSG`。
- `c.req.json()`・`text()`・`arrayBuffer()`・`parseBody()`・`validator`・`c.req.query()`。
- JSX・`css`・SSE（`streamSSE`）。
- wildcardのroute・middleware、正規表現のroute。

使う・使わないは、試験で固定する。
- `package:check`の束で、取り込むHonoのmoduleを数える。
- 使わない機能のimportを`check-boundaries`で拒否する。

### 3. route・path・methodは既定でdeny

- routeは、起動時に管理者が登録する。登録する値は次のとおり。
  - method、path、本文の型（なし、またはJSONのDTOの制限）、handler。
  - 認可・投影・DLP・最終の検査の段は、G1-03の層が合成したrouteとして通す（DOC-10 (a)で改めた。それまでは、参照ホストのhandlerが`enforceRead`を呼ぶ）。
  - 登録が誤っていれば、`TypeError`で起動しない。
- **pathは、decodeせずに検査する。** 正規の形でないpathは、routeを探す前に404にする（Honoのdecodeに頼らない）。
  - 正規の形とは、`/`で始まり、空でない段が`/`で区切られたものである。
  - 段の文字は`[A-Za-z0-9._~-]`だけで、`.`・`..`の段は認めない（`fetch(Request)`以外の入口に備える検査。下の注を見る）。
  - したがって、`%`・`\`・空白・非ASCII・`//`は認めない。
  - URLの長さの上限は2,048。超えれば414。
  - **注（DOC-10 (e)の訂正）:** Gatewayは、受けた`Request.url`のpathを、decodeせずに検査する。dot segment（`%2e`の形を含む）の解決と`\`の扱いは、`Request`を作るadapter（またはホストの入口）が先に行う。生のrequest targetでの拒否が要るときは、adapterか前段の要件とする。前段（Ingressなど）は、Gatewayと違うpathで許可を判定しない。
- 登録したpathに、登録していないmethodで来たときは、`Allow`つきの405にする。`HEAD`・`OPTIONS`も、登録していなければ同じ405にする。method・pathの検査はHonoへ渡す前に行うので、Honoの`HEAD`の扱い（`GET`のhandlerの実行）は起こらない。
- queryは、routeが宣言したキーだけを受ける。キーごとに1回、値は上限つき。それ以外は400。Honoのquery解析は使わない。
- `Host`・`Forwarded`・`X-Forwarded-*`で、送り先・URL・schemeを決めない。

### 4. requestの上限と本文（G03・G06の入力側）

- **ヘッダー:**
  - `Content-Encoding`は、なし（identity）だけを受ける（他は415）。
  - `Content-Type`は、routeが登録した値だけを受ける（初期は`application/json`。パラメーターは`charset=utf-8`だけ。他は415）。
  - 本文のないrouteに本文が来たら、400。
- **本文の読取り:** `request.body`のstreamを、自前の上限つきの読取りで読む。
  - 宣言された`Content-Length`が上限を超えれば、読む前に413。
  - 読んだbytesの累積が上限を超えれば、readerをcancelして413。
  - chunkの数が上限を超えれば、readerをcancelして413。
  - 締切を過ぎたら、readerをcancelして503。
  - 上限の既定は、bytes 1 MiB（参照ホストと同じ）。chunkの数の既定は、G1-02bで実測して決める。
- **本文の解釈（§5のparser）:**
  - fatalなUTF-8でdecodeし、BOMは拒否する。
  - `JSON.parse`で解釈する。
  - 重複キー・深さ（16）・node数（10,000）を、1回の走査で検査する（04 §5の上限）。
  - DTOの形（キーの集合と型）は、routeの検査で見る。
- **締切と同時数:**
  - 締切は、requestごとに1つ（既定5秒）とし、本文の読取りから応答を作り終えるまでに効かせる。
  - 同時に処理するrequestの数に上限を置き、超えたら503にする。

### 5. JSONの重複キーは、参照ホストの検査をパッケージに上げて使う

05 §1が「G1で採用・固定する」としたparserは、外部のライブラリでなく、自前にする。

- 参照ホストの`hasDuplicateKeys`は、`JSON.parse`を通った文字列だけを走査する。objectごとにキーの集合を持つ。キーは`JSON.parse`で比べるので、`"a"`と`"\u0061"`も重複として見つける。
- これを`@accesskit/gateway`に上げ、深さとnode数の検査と合わせて1回の走査にする。
- 性質試験で確かめる。比較の相手は、重複を数える独立の実装で、ランダムなJSONと、エスケープの違うキーを使う。
- 上げた後、参照ホストはパッケージの関数を使う（G1-02d）。
- 参照ホストへは、subpath `@accesskit/gateway/json`で`parseStrictJson`と`withinJsonLimits`を出す（DOC-10 (c)）。このentryはHonoをimportしない。参照ホストは、HTTPの本文と保存したpolicy文書の両方でこれを使い、`hasDuplicateKeys`は消す。

### 6. 応答はbufferし、閉じた形で返す（G06の出力側）

- handlerが返すのは、statusと、JSONにできる値（またはbytes）だけにする。
  - `ReadableStream`・`Response`・`Blob`など、streamや任意のヘッダーを返す形は受けない（500）。
- Gatewayは、本文を全体で作って大きさの上限で検査し、`Content-Length`を計算して付ける。
- 応答のヘッダーは、Gatewayが付けるものだけにする。
  - `content-type: application/json; charset=utf-8`、`content-length`、`cache-control: no-store`、`x-content-type-options: nosniff`。
  - 405の`Allow`。401の`WWW-Authenticate: Bearer`。
  - 200・201の答えが`etag`を持つときの`ETag: "<値>"`（DOC-10 (b)）。値は`%x21 / %x23-7E`の1〜256文字だけで、外れれば500（`answer_invalid`）。`If-Match`・`If-None-Match`は読まない。
- **エラーは閉じた形にする:**
  - 本文は`{ "code": ..., "correlationId": ... }`。
  - `code`は参照ホストに揃える（DOC-10 (d)）。401は`unauthenticated`、500は`internal_error`。
  - `onError`は例外の内容を出さず、閉じた`code`と`correlationId`の500を返す。
  - 例外は、ホストが渡したログ関数に、閉じた種類だけを渡す（INV-14）。

### 7. 認証はBearerだけ、ADR-058の結果を使う

- `Authorization`ヘッダーは、ちょうど1つで、`Bearer <token>`の形だけを受ける。
  - schemeは大文字・小文字を区別しない。tokenはJWSのcompactの文字の範囲。
  - 他のscheme・複数・空は401（Honoの`jwt` middlewareのadvisory、schemeを問わない問題を避ける）。
- tokenは、ホストが渡す検証の関数（`createJwksVerifier(...).verify`）で検証する。
  - `rejected`は401。
  - `unavailable`は503。
  - `verified`だけが、ホストの主体の解決へ進む。主体の解決は、ホストの関数が行う（ADR-058 §3。disabled・所属・epochはホストが確かめる）。
- 認証のないrouteは作れない。登録で、認証の段を省けない。

### 8. 参照ホストへの組込みと、deltaの分け方

- **G1-02b:** `@accesskit/gateway`の骨組み。Hono 4.13.23を導入し、route・path・method・query（§3）、requestの上限と本文（§4・§5）、応答（§6）を作る。試験は実loopback HTTP（`@hono/node-server` 2.1.11を試験だけに）で、G03・G06を確かめる。
- **G1-02c:** Bearerの認証（§7）と同時数。`@accesskit/identity-jose`と合わせた試験。
- **G1-02d:** 参照ホストの1つのroute（チケットのGET）を、Gateway経由に置き換える。Bearer（JWT）で受け、直接の経路が残らないことを試験する（G05）。参照ホストは`@hono/node-server`を依存に持つ（exampleだけ）。
- **G1-03:** upstreamの呼出し（許可した送り先だけ、締切、mock。G04・G05）。段を合成する層と合わせて、[ADR-060](ADR-060-composed-routes-and-upstream.md)で分け方を決めた（DOC-13、2026-12-18 PO決定で提案どおり）。

### G1-02bで具体化したこと

決定（PO決定1〜4）は変えていない（[G1-02bの記録§7](../measurements/G1-02b-gateway.md)）。

- **routeの引数:** Gatewayが、正規のpathから自分で取り出す。§2の`c.req.param()`は使わない。Honoは、dispatchだけをする。
- **認証:** G1-02bでは、hostの`authenticate(headers, signal)`を必須の関数として受ける。§7のBearer（`Authorization`の形とADR-058の結果からこの関数を作る部品）は、G1-02cで足す。認証のないrouteは、G1-02bの時点でも作れない。
- **Content-Encoding:** `identity`も含め、ヘッダーがあれば415にする。
- **fragment:** request targetにfragmentがあれば400にする。
- **重なるroute:** 同じpathに合いうる違うpattern（`/a/:id`と`/a/b`、引数の名前だけが違う`/a/:id`と`/a/:name`）は、登録で拒否する。Gatewayの判定とHonoの判定がずれないようにするためである。
- **本文のないroute（§4）:** `Transfer-Encoding`も`Content-Length`もなくても、`Request`に本文があれば上限0 bytesで読み、1 byteでもあれば400にする。hostが作った`Request`は、どちらのヘッダーもなく本文を持てるためである。
- **答え:** handlerの答えは`{ status, body }`か`{ status, bytes }`で、statusは閉じた一覧（200・201・400・403・404・409・412・422・428・503）のどれかとする。`body`のobjectと配列は、`toJSON`を持たない素のものだけを受ける。
- **既定の上限:**
  - chunkの数は4,096。loopbackで1 MiBは17〜18 chunkだった。
  - 応答は1 MiB。
- **adapterの前処理:** @hono/node-server 2.1.11は、dot segmentを`new URL`で解決してから渡し、`\`は自身で400にする。Gatewayは、渡された`Request.url`で判定する。

### G1-02cで具体化したこと

決定（PO決定1〜4）は変えていない（[G1-02cの記録§6](../measurements/G1-02c-bearer.md)）。

- **Bearerは部品にする（§7）:** `createBearerAuthenticator({ verify, now, resolve })`が、`createGateway`の`authenticate`を作る。`authenticate`は今も必須なので、認証のないrouteは作れない。
  - `verify`はADR-058の検証（`createJwksVerifier(...).verify`）、`now`はホストの時計、`resolve`はホストの主体の解決である。
  - `resolve`が受けるのは、凍結した`{ profileId, issuer, subject }`とsignalだけである。tokenとclaimは渡さない。
  - 検証の結果が閉じた形でなければ（`verified`の項目の欠け、知らない`status`、不正な時刻）、500と`authenticate_error`にする。許可にはしない。
- **`Authorization`の形:** `Bearer`（大文字・小文字は問わない）、空白1つ、JWSのcompact（base64urlの3つの段）だけを受ける。
  - 2つのヘッダーは、`Headers`が`, `でつなぐので拒否される。@hono/node-server 2.1.11は、Nodeが捨てる重複の`Authorization`も`rawHeaders`から渡す（試験で401を確かめた）。
  - 形の違うヘッダーでは、時計も検証も呼ばない。
- **`@accesskit/identity-jose`は型だけのpeer（§1の改め）:** 検証の結果の型（`VerifyResult`）だけを使うので、`dependencies`でなく`peerDependencies`にする（`@accesskit/dlp-detectors`と同じ形）。実行時のimportはない。
- **同時数（§4）:** `limits.maxConcurrent`（既定64、1〜65,536）。
  - 数えるのはroutingを通った要求だけで、404・405は数えない。上限を超えれば、すぐに503を返し、ホストの関数は何も呼ばない。
  - 要求は、答えを作り終え、かつ自分が呼んだホストの関数（`authenticate`・handler）がすべて終わるまで、枠を持つ。signalを無視するhandlerは、503の後も枠を使い続ける。上流を守るためである。
  - 枠は同期的に数える。ホストの関数がすべて終わっていれば、`fetch`の答えが呼び手に届く前に返す（PR #75のレビュー）。

### G1-02eで実装したこと

DOC-09のH-2(2)・M-2(1)と、DOC-10の決定(b)〜(d)を実装した（[G1-02eの記録](../measurements/G1-02e-gateway-decisions.md)）。決定は変えていない。(a)の層はG1-03で作る。

- **締切（§4）:** 要求の締切を、`setTimeout`と`AbortController`で作り、答えを作り終えたら`clearTimeout`で消す。
  - 締切の前に終わった要求は、timerを残さない。その要求のsignalは、後でabortしない。
  - `check-boundaries`の規則は、`deadlineIn`（`AbortSignal.timeout`だけ）から`clearedTimerIn`（`setTimeout`だけ、同じファイルに`clearTimeout`が要る）に替えた。
- **答えの大きさ（§6）:** 大きさを、コピー・encode・decodeの前に見る。
  - `bytes`は、`byteLength`をコピーとUTF-8のdecode・`JSON.parse`の前に見る。
  - `body`は、`JSON.stringify`の文字列の長さを、encodeの前に見る。UTF-8のbytesの数は、UTF-16のcode unitの数より少なくならないためである。encodeの後にも、bytesの数を見る。
- **`etag`（§6、DOC-10 (b)）:** 答えに`etag`のキーがあれば、値は`%x21 / %x23-7E`の1〜256文字の文字列で、statusは200か201でなければならない。外れれば500（`answer_invalid`）。キーがあって値が`undefined`の答えも500にする（キーの集合は今までどおり閉じている）。
  - Gatewayは`ETag: "<値>"`を付ける。`If-Match`・`If-None-Match`は読まない。
  - 値の正規表現は外に出さない。共有した`RegExp`は、持ち手が`compile`で変えられるためである。
- **エラーの`code`（§6、DOC-10 (d)）:** 401は`unauthenticated`、500は`internal_error`にした。
- **`@accesskit/gateway/json`（§5、DOC-10 (c)）:** `parseStrictJson`と`withinJsonLimits`を出す。
  - このentryは他のmoduleをimportしない（bundleは`dist/json.js`だけ）。
  - 公開の関数なので、型の違う引数は`TypeError`にする。上限は、整数の`maxDepth`（1〜64）と`maxNodes`（1〜1,000,000）で、1回だけ読む。
  - 参照ホストの`hasDuplicateKeys`の置換えは、G1-02dで行う。

### G1-02dで実装したこと

§8のG1-02dを実装した（[G1-02dの記録](../measurements/G1-02d-gateway-ticket-get.md)）。決定（PO決定1〜4、DOC-10）は変えていない。

- **振り分け:** 参照ホストの`node:http`のserverは、`GET`で`/v1/tickets/`で始まる要求を、すべて`@hono/node-server`（`getRequestListener`）でGatewayへ渡す。pathの意味はGatewayだけが決める。旧入口のチケットの単一のGETは404だけを返す（届かない。防御の二重化）。他のrouteは、G1-03まで旧入口とセッションのtokenに残す。
- **主体の解決（ADR-058 §3）:** 検証した`{ profileId, issuer, subject }`を、ホストの束縛で1つのtenantの1つの主体に結び付ける。束縛がない、またはそのtenantで今snapshotがない主体は401。tokenからは何も取らず、要求ごとに今のsnapshotを読む。要求の中で古くなれば、その要求の中だけで読み直す。
- **段:** DOC-10 (a)のとおり、G1-03の層ができるまで、handlerが参照ホストの単一のGETの手順（`enforceRead`）を呼ぶ。旧入口の他の型と同じ関数で答えを作り、直接の経路との答えの一致を試験した。
- **締切の理由（§4の具体化）:** Gatewayの締切のabortの理由を`TimeoutError`にした。handlerが、締切をクライアントの中止と区別できる（`@accesskit/enforcement`は`DEADLINE_EXCEEDED`にする）。
- **JSON（§5）:** 参照ホストは、HTTPの本文と保存したpolicy文書の両方で`@accesskit/gateway/json`の`parseStrictJson`を使い、`hasDuplicateKeys`は消した。
- **変わった振る舞い:** queryのある要求は400（前は404）。pathの段はunreservedの文字だけ。ホストの締切は100〜60,000 ms。締切を過ぎればhandlerに関わらず503（DLPの後の確かめが間に合わないときも。前は404）。

### DOC-09で足したdelta（G1-02dの前）

外部レビューの指摘を受け、POの指示（2026-12-17）で、G1-02dの前に次を行う（[DOC-09の記録§4](../measurements/DOC-09-external-review.md)）。決定（PO決定1〜4）は、まだ変えていない。

- **§3の「認可・DLPの段」は、G1-02b・G1-02cで実装していない。** routeの登録は、method・path・本文の型・query・handlerだけである。置き場所は、DOC-10でPOが決める。
- **順:**
  1. **CI-02:** 性質試験をすべて`AK_SEED`・`AK_RUNS`に従わせる。
  2. **G1-01d:** Bearerの待ちを、要求のsignalで止める（`verify`にsignalを渡す）。JWKSの本文の読取りの後始末。
  3. **DOC-10:** このADRの改め案（proposed）。認可・投影・DLPの段の置き場所、答えの`ETag`、重複キーの検査の渡し方、エラーの`code`、§3のdot segmentの文。
  4. **G1-02e:** 締切を終わったら消すtimerにする。答えの大きさを解釈の前に見る。DOC-10の決定を実装する。
  5. **DOC-11・I3-04d:** 一覧（ADR-055のP2）の行を、保護と出力のDLPへつなぐ。
  6. **G1-02d:** §8のとおり。旧`node:http`の入口に同じ経路が残らないことも試験する。
- `G1-02e`はG1-02dより先に行う。`G1-02d`の名前は、既存の記録が参照しているので変えない。

## 改め案（DOC-10、2026-12-18 PO決定）

外部レビューの指摘H-1とM-2(2)に対する、このADRの改め案である（[DOC-10の記録](../measurements/DOC-10-gateway-amendment.md)）。2026-12-18、POは(a)〜(d)をすべて提案どおりに決めた（「POに決めてほしいこと」5〜8）。§3・§5・§6・Compatibilityの文は、決定に合わせて改めた。PO決定1〜4は変えていない。実装はG1-02eで行う（(a)の層はG1-03）。以下は、決める前の案を、比べた記録として残す。

### (a) 認可・投影・DLP・最終のepochの段の置き場所（決定: 提案どおり）

今のGatewayの`GatewayRoute`は、method・path・本文の型・query・handlerだけを持つ。§3の「認可・DLPの段」は登録にない。参照ホストは、handlerの中で`enforceRead`（`@accesskit/enforcement`）を呼び、読込み・認可・投影・出力のDLP・最終の検査（epochとversion）を1つの呼出しで行っている。

- **案1: Gatewayが段を持つ。**
  - routeの登録に、read・writeの段（`enforceRead`・`enforceWrite`の計画を作るホストの関数）を必須にする。Gatewayが自分で呼び、`deliver`の`ProtectedResponse`だけを200の本文にする。
  - Gatewayは`@accesskit/enforcement`・`@accesskit/core`・`@accesskit/protector-json`に依存する（peer）。HTTPの部品が認可の部品と結び付き、Honoの見直しと認可の見直しが重なる。
  - 一覧（DOC-11）・writeの答え（receiptと再認可した項目の組）・upstreamの呼出し（G1-03）の形も、Gatewayの中で決めることになる。G1-02dの前に大きなdeltaが要る。
- **案2（提案、採用）: Gatewayは、HTTPと認証の境界に限る。段の合成は、その上の層（G1-03）で必ず行う。**
  - `@accesskit/gateway`の`.`は、今のまま（routing・上限・本文・応答・Bearer）にする。認可の部品には依存しない。
  - G1-03で、段を合成する層を作る。read・write・一覧・upstreamの呼出しを、`enforceRead`・`enforceWrite`（とDOC-11の一覧）で組み、Gatewayに登録するrouteを作る。
  - 段を省けない形は、その層で作る。Gatewayは、その層が作ったroute（印で確かめる）だけを、resourceの本文を返すrouteとして受ける。印のないhandlerを残すか（試験・稼働の確認のため）と、層の置き場所（`@accesskit/gateway`のsubpathか、別のパッケージか）は、G1-03のADRで決める。
  - G1-02dの1つのroute（チケットのGET）は、それまで参照ホストのhandlerが`enforceRead`を呼ぶ（今の参照ホストと同じ経路）。G1-02dの試験で、直接の経路との答えの一致を確かめる。
  - §3の文を「routeの登録は、G1-03の層が段を合成したものを通す」に改める。
- **案3: Gatewayは境界に限り、段の合成はホストの責任にする（文書だけ）。**
  - 最も軽い。ただし、05 §1の「各routeは…必須」を、型でも登録でも守れない。段を忘れたrouteは、そのまま答えを返す。

### (b) 答えの`ETag`（決定: 提案どおり）

参照ホストの単一のGETの200は、認可した時点のversionを`ETag`で返す（ADR-040、I1-04）。クライアントはそれをPATCHの`expectedVersion`に使う。Gatewayの答えは`{ status, body }`か`{ status, bytes }`だけで、他のキーは500である。

- **案（提案、採用）:** 答えに省略できる`etag`を足す。
  - 許すのはstatusが200・201の答えだけ。値は、`@accesskit/core`がresourceのversionに求める形（`isOpaqueToken`: 見えるASCII、1〜256文字）から`"`を除いたもの（`%x21 / %x23-7E`、RFC 9110の`etagc`の範囲）だけ。外れれば500（`answer_invalid`）。
  - Gatewayが`ETag: "<値>"`（強いETag）を付ける。他のヘッダーは今までどおり付けさせない（§6）。
  - `If-Match`・`If-None-Match`はGatewayでは読まない（304・412をGatewayは作らない）。versionの照合は、今までどおり本文の`expectedVersion`で行う。
  - (a)が案2なら、G1-03の層では、値を`enforceRead`の証跡のversionから作り、handlerに選ばせない。
- **他の案:** versionを本文に入れ、`ETag`をやめる。contracts/11 §4のPATCHの流れと参照ホストの答えが変わるので、提案しない。

### (c) 重複キーの検査を参照ホストへ渡す形（決定: 提案どおり）

§5とPO決定4は「参照ホストの検査をパッケージに上げ、上げた後は参照ホストがパッケージの関数を使う」とした。ところが、`parseStrictJson`は`@accesskit/gateway`の中でしか使えない。参照ホストは、HTTPの本文のほかに、保存したpolicy文書の読込み（`policy.mjs`）でも`hasDuplicateKeys`を使う。

- **案1（提案、採用）:** subpath `@accesskit/gateway/json`で、`parseStrictJson`と`withinJsonLimits`を出す。
  - このentryはHonoをimportしない（今の`json.ts`のまま、pureな関数だけ）。上限（深さ・値の数）は呼び手が渡す。
  - 参照ホストは、HTTPの本文とpolicy文書の両方で、これを使う。`hasDuplicateKeys`は消す。同じ検査が1つになる。
- **案2:** 出さない。参照ホストは、Gateway経由のrouteではGatewayの検査を、残りの経路（`node:http`の入口、policy文書）では自分の`hasDuplicateKeys`を使う。全部の経路がGatewayに移るまで、検査が2つ残る。§5の「上げた後、参照ホストはパッケージの関数を使う」とCompatibilityの文を改める。

### (d) エラーの`code`（決定: 提案どおり）

閉じた`code`は、9つのstatusのうち7つで同じで、2つで違う。

| status | 参照ホスト | Gateway |
|---|---|---|
| 401 | `unauthenticated` | `unauthorized` |
| 500 | `internal_error` | `internal` |

400・404・405・413・414・415・503は、どちらも同じ（`bad_request`・`not_found`・`method_not_allowed`・`payload_too_large`・`uri_too_long`・`unsupported_media_type`・`unavailable`）。route固有の`code`（`invalid_cursor`・`version_conflict`・`operation_conflict`など）は、handlerの答えの本文なので、この表に入らない。

- **案1（提案、採用）:** Gatewayを参照ホストに揃える（`unauthenticated`・`internal_error`）。
  - 参照ホストの`code`はI1から使っている。Gatewayはまだ公開していない（`private`、`0.0.0`）。
  - contracts/11 §4は「HTTP 401は認証不成立」とする。`unauthenticated`の方が意味に合う。
  - G1-02dで1つのrouteを移しても、クライアントから見た`code`は変わらない。
  - Gatewayの401の`WWW-Authenticate: Bearer`は残す（参照ホストの401にはない。参照ホストの入口はBearerでないため）。
- **案2:** 参照ホストをGatewayに揃える。参照ホストの経路と試験を変える。

### (e) §3のdot segmentの文（訂正。決定ではない。§3に反映した）

§3は「`.`・`..`の段は認めない」と書いた。`fetch(Request)`では、この検査は働かない。`Request`を作るときに、URLの解析（WHATWG URL）が先にpathを正規化するためである（Node v26.13.0で確かめた。DOC-10の記録§3）。

- `/v1/a/../b`は`/v1/b`に、`/v1/./a`は`/v1/a`になる。`%2e%2e`・`.%2e`・`%2E`も`..`・`.`として解決される（`/v1/%2e%2e/a`は`/a`）。
- `\`は`/`になる（@hono/node-server 2.1.11は、その前に400にする。G1-02bの記録）。
- 非ASCIIと空白は`%`でencodeされるので、Gatewayの検査で404になる。`//`は残るので、Gatewayの検査で404になる。

訂正の文: 「Gatewayは、受けた`Request.url`のpathを、decodeせずに検査する。dot segment（`%2e`の形を含む）の解決と`\`の扱いは、`Request`を作るadapter（またはホストの入口）が先に行う。生のrequest targetでの拒否が要るときは、adapterか前段の要件とする。前段（Ingressなど）は、Gatewayと違うpathで許可を判定しない。」Gatewayの`.`・`..`の検査は、`fetch(Request)`以外の入口に備えて残す。

## RV-08で改めたこと（DOC-17 R-11、2026-12-20）

独立レビューのP2の直し（[RV-08の記録](../measurements/RV-08-gateway-close.md)）。Gatewayは、答えを返す前に、読まれていない本文が残りうるか（streamが触られていない、かつ、本文のstream・`Transfer-Encoding`・0でない`Content-Length`のどれかがある）を見て、残りうれば`Connection: close`を付ける。前は本文の検査の答え（415・413・400・503）にだけ付け、本文を読む前に断る答え（要求先の400・414、404、405、同時数の上限の503、認証の401・503・500、queryの400）には付けなかった。本文を読んだ後の答えと、本文のない要求の答えは変わらない。statusと本文、公開の型は変えていない。

## Alternatives

- **Honoのmiddleware（`bodyLimit`・`jwt`・`validator`）を使う:** コードは少ない。ただし、`bodyLimit`はchunkedで迂回された（2件）。`jwt`はschemeを問わなかった。`parseBody`・`validator`にもadvisoryがある。重複キーも拒否しない。05 §1の要求を満たすには、結局自前の検査が要る。
- **Honoを使わず、`node:http`の上に自前で作る（参照ホストと同じ）:** 依存は増えない。ただし、02と05がHonoを指定している。Web標準の`Request`・`Response`で、Node以外のruntimeにも出せる利点もなくなる。§1のとおりHonoの型を出さなければ、後でこの案へ移れる。
- **hono 5.xを待つ:** 5.0.0は2026-12-08の公開で、14日を満たすのは2026-12-22である。メジャー版の直後で、変更点の評価もまだである。4.xは並行して保守されている。G1-02bは4.13.23で始め、5.xへの移行は別のdeltaで見直す。
- **重複キーを拒否できる外部のparserを使う:** 今回は調べていない（記録§4）。上限（深さ・node数）と同じ走査にしたいので、依存を足す利点が小さい。
- **重複キーのあるrouteを未対応にする（05 §1の退路）:** 本文のあるroute（PATCH・PAP）がすべて未対応になる。
- **Node用adapterを製品パッケージに含める:** ホストはすぐ動かせる。ただし、adapterのadvisory（`serveStatic`・pathの`\`・WebSocket）を製品が抱える。Node以外のruntimeでは不要になる。

## Security invariants

- **INV-01:** 未登録のroute・method、正規でないpath、認証の失敗、上限の超過、締切は、どれもhandlerに届かない。
- **INV-14:** 例外の内容・token・本文を、応答・ログ・指標に出さない。閉じた`code`だけにする。
- **INV-17:** stream・添付・未知のMIME・未登録のrouteを素通ししない（§3・§4・§6）。
- **S12:** bytes・chunkの数・締切・同時数の上限。正規表現は固定のものだけ。
- **S13:** 固定のrouteだけ。直接の経路は、参照ホストで試験する（G1-02d）。
- **S19:** 外部の依存はhonoの正確な版だけ（ADR-019）。`@accesskit/identity-jose`は、検証の結果の型のために使う。Node用adapterはexampleと試験だけ。
- **S20:** 応答は全体をbufferし、streamを返さない。

## Compatibility

- 新しいパッケージで、既存のパッケージ・契約は変えない。
- 参照ホストの既存の入口（`node:http`）は、G1-02dでチケットの単一のGETだけをGatewayに移した。他のrouteは、G1-03以降に移すまで旧入口に残る。
- 重複キーの検査を上げた後、参照ホストはパッケージの関数を使う。振る舞いは変えない。
- DOC-10の決定で、Gatewayの401と500の`code`が変わる（`unauthorized`→`unauthenticated`、`internal`→`internal_error`）。Gatewayはまだ公開していない（`private`、`0.0.0`）ので、外の利用者はいない。答えに省略できる`etag`が足される。既存のhandlerの答えは、そのまま通る。

## Verification evidence

- G1-02a: honoと@hono/node-serverの依存調査。Honoのpath・405・エラー処理・本文の読取りの振る舞いを、4.13.23のソースで確かめた（[記録](../measurements/G1-02a-hono-dependency.md)）。honoはまだ導入していない。
- G1-02b（G03・G06）: `@accesskit/gateway`の骨組み（§2〜§6）。hono 4.13.23を導入し、@hono/node-server 2.1.11は試験だけに使う。
  - 実loopback HTTPと生のsocket、`fetch(Request)`への直接の呼出しで、試験18件（strict JSON 4件、Gateway 14件）を行った。
  - 試験した点: route・path・method（`HEAD`を含む）、認証が先、query、本文の形・大きさ・chunkの数・締切、答えの検査、Honoとの判定の一致（性質試験）、設定。
  - 欠陥注入は35/35を検出した（[記録](../measurements/G1-02b-gateway.md)）。PR #74のレビューで見つかった3件（引数の名前だけが違うroute、ヘッダーのない本文、配列の`toJSON`）を直し、その欠陥を加えた。
- G1-02c（§7・§4）: Bearerの認証（`createBearerAuthenticator`）と同時数（`limits.maxConcurrent`）。
  - 本物の`createJwksVerifier`と、Web Cryptoで作った合成のtokenで、試験12件（Bearer 6件、同時数 6件）を行った。2つの`Authorization`は、@hono/node-server 2.1.11の上で401になる。
  - 欠陥注入は22/22を検出した。G1-02bの35件も、この変更の上で検出した（[記録](../measurements/G1-02c-bearer.md)）。

- G1-02e（§4・§5・§6、DOC-10 (b)〜(d)）: 締切のtimer、答えの大きさの検査の順、`etag`、エラーの`code`、`./json`。試験は答え9件と`./json`の1件を足し、既存の試験の`code`を改めた。欠陥注入とその他の検証は、[記録](../measurements/G1-02e-gateway-decisions.md)に書いた。

- G1-02d（§8、G05）: 参照ホストのチケットのGETをGateway経由にした。Bearer（JWT）は本物の`createJwksVerifier`と合成の鍵で検証する。
  - 新しい試験8件（直接の経路との答えの一致、Bearerだけが入れること、生のrequest target 128要求で直接の経路がないこと、要求の中で古くなったsnapshot、ログ、締切の範囲、束縛）。参照ホストの既存の試験は、チケットの単一のGETだけJWTを送るように改めた。
  - 欠陥注入は15/15を検出した（同値1）。D2-03c・G1-02b・G1-02c・G1-02eの一覧も、この変更の上で検出した（[記録](../measurements/G1-02d-gateway-ticket-get.md)）。

## Rollback

パッケージは参照ホストに組み込む前なので、外せば戻る。Honoを差し替えるときは、§1のとおり公開の形が`fetch(Request)`だけなので、パッケージの中だけを書き換える。

## POに決めてほしいこと

2026-12-17のPO決定（DOC-08）: 提案どおりacceptedにした。1〜4はすべて提案どおり。

1. **置き場所:** 新しい製品パッケージ`@accesskit/gateway`にし、Honoの型を外に出さないか（§1）。
2. **Node用adapter:** 製品パッケージは`@hono/node-server`に依存しないか（§1）。参照ホストと試験は2.1.11を使う。
3. **Honoの版:** 4.13.23で始め、5.xは14日を満たした後に別のdeltaで見直すか（Alternatives）。
4. **JSONの重複キー:** 外部のparserでなく、参照ホストの検査をパッケージに上げて、05 §1の「採用・固定するparser」とするか（§5）。

2026-12-18のPO決定（DOC-10）: 5〜8はすべて提案どおり。

5. **段の置き場所:** Gatewayは、HTTPと認証の境界に限り、認可・投影・DLP・最終の検査の段の合成は、G1-03の層で必ず行うか（改め案(a)の案2）。
6. **`ETag`:** 200・201の答えに、省略できる閉じた`etag`を許すか（改め案(b)）。
7. **JSONの検査の渡し方:** subpath `@accesskit/gateway/json`で出し、参照ホストの`hasDuplicateKeys`を消すか（改め案(c)の案1）。
8. **エラーの`code`:** Gatewayを参照ホストに揃え、401を`unauthenticated`、500を`internal_error`にするか（改め案(d)の案1）。
