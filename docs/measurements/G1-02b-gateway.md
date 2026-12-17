# G1-02b | `@accesskit/gateway`の骨組みと上限つきのHTTP（受入G03・G06）

- 実施日: 2026-12-17 JST
- ブランチ: `g1/02b-gateway`（main `243a572`の上）
- 位置付け: G1-02の2つ目。ADR-059（accepted、DOC-08）の§2〜§6を実装した
- 受入: G03（実chunkの累積、上限の境界、fatalなUTF-8のdecode、後始末）、G06（stream・添付・未知の形式を素通ししない）
- 関係: ADR-059、ADR-019、05 §1、06 S12・S20、12 INV-01・INV-14・INV-17
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、hono 4.13.23、@hono/node-server 2.1.11（試験だけ）、fast-check 4.10.3

## 1. 変更範囲

| ファイル | 内容 |
|---|---|
| `packages/gateway/`（新規） | `createGateway`（§2）。`src/index.ts`・`route.ts`・`body.ts`・`json.ts` |
| `packages/gateway/test/`（新規） | `json.test.mjs` 4件、`gateway.test.mjs` 14件（§3） |
| `scripts/faults/G1-02b.mjs`（新規） | 欠陥注入35件（§4）。`test/scripts/fault-injection.test.mjs`に登録 |
| `scripts/check-boundaries.mjs`、`test/scripts/check-boundaries.test.mjs` | `gateway`の規則。新しい選択肢`rootOnly`で、`hono`はroot（`"hono"`）だけをimportできる。その試験1件 |
| `scripts/package-check.mjs`、`test/consumer/app.mjs`、`test/consumer/gateway.ts`、`test/consumer/tsconfig.plan-kysely.json` | 配布の検査（§5） |
| `tsconfig.json` | `packages/gateway`への参照 |
| `pnpm-lock.yaml` | hono 4.13.23、@hono/node-server 2.1.11（§6） |
| `docs/adr/ADR-059-hono-gateway.md`、`docs/adr/README.md` | 具体化したこと（§7）と証跡 |

## 2. 実装（`createGateway({ routes, authenticate, log?, limits? })`）

公開するのは`fetch(request: Request): Promise<Response>`だけである。宣言（`.d.ts`）にHonoの型は出ない（試験で確かめた）。

**要求の流れ**（どれかで止まれば、handlerは動かない）

1. **URL**（Honoへ渡す前に判定する）
   - pathとqueryで2,048 bytesを超えれば414。fragmentがあれば400。
   - pathはdecodeせずに検査し、正規の形でなければ404。段は`[A-Za-z0-9._~-]`だけで、空の段・`.`・`..`は認めない。
   - どのrouteにも合わなければ404。
   - そのpathに登録したmethodでなければ、`Allow`つきの405。`HEAD`・`OPTIONS`もこれに入る。
2. **Hono**が、登録したrouteのhandlerへ渡す。Honoの判定がGateway自身の判定と違えば500になり、`routing_mismatch`を記録する。
3. **締切**が始まる（既定5秒、`AbortSignal.timeout`とclientの切断）。認証・本文・handlerは、すべてこの締切の中で動く。過ぎれば503。
4. **認証:** `authenticate(headers, signal)`を呼ぶ。渡すのはヘッダーだけで、本文は読む前である。
   - 結果が`rejected`なら401（`WWW-Authenticate: Bearer`つき）、`unavailable`なら503。
   - 形の違う結果・例外は500で、`authenticate_error`を記録する。
5. **query:** routeが宣言したキーだけを受ける。
   - キーは1回ずつ。値は1文字以上、`maxLength`以下。
   - 値は`decodeURIComponent`で厳密にdecodeし、`+`は`+`のまま。
   - 違反は400。
6. **ヘッダーと本文**
   - `Content-Encoding`は、ヘッダーがあれば415（`identity`も含む）。
   - 本文のないroute（`GET`・`DELETE`と`body: 'none'`）に`Transfer-Encoding`か0でない`Content-Length`があれば、400。
     - ヘッダーは、本文がないことの証明にならない。hostが作った`Request`は、どちらのヘッダーもなく本文を持てる。そこで、`Request`に本文があれば、上限0 bytesで読む。1 byteでもあれば400、締切までに終わらなければ503。空のstream（adapterが`Content-Length: 0`のPOSTに付けるもの）は通る。
   - JSONのroute:
     - `Content-Type`は`application/json`だけで、パラメーターは`charset=utf-8`だけ（他は415）。
     - 宣言された長さが上限を超えれば、読む前に413。
     - 本文は`body.ts`で読む（§3の各段）。
     - 解釈は`json.ts`で行う。fatalなUTF-8で読み、BOMは拒否する。重複キー・深さ・値の数は1回の走査で検査し、その後`JSON.parse`する。違反は400。
7. **handlerの答え:** 受けるのは`{ status, body }`（JSONの値）か`{ status, bytes }`（JSONのbytes）だけである。
   - statusは`ANSWER_STATUSES`（200・201・400・403・404・409・412・422・428・503）のどれか。
   - 大きさは`maxResponseBytes`（既定1 MiB）以下。
   - これ以外（stream・`Response`・ヘッダーのキー・302・204・NaN・`Date`・`Map`・循環・JSONでないbytes）は500で、`answer_invalid`を記録する。
   - objectと配列は、`toJSON`を持たない素のものだけを受ける。配列の`toJSON`（自身のものも継承したものも）と配列のsubclassも拒否する。`JSON.stringify`が検査の後にその関数を呼び、検査した値と違うものを書くからである。
   - Gatewayが本文と4つのヘッダー（`content-type`・`content-length`・`cache-control: no-store`・`x-content-type-options: nosniff`）を書く。

**エラーの本文**は`{ "code", "correlationId" }`だけで、例外の内容・path・本文は入れない。correlation IDは、Web Cryptoの16 bytesをbase64urlにした22文字である。hostの`log`が受け取るのは、閉じた`kind`と、登録したpattern（例: `GET /v1/tickets/:id`）だけである。

**本文の上限**（`limits`。範囲の外は`TypeError`）

| 設定 | 既定 | 範囲 |
|---|---|---|
| `maxUrlBytes` | 2,048 | 256〜8,192 |
| `maxBodyBytes` | 1 MiB | 1,024〜16 MiB |
| `maxBodyChunks` | 4,096 | 1〜1,048,576 |
| `maxResponseBytes` | 1 MiB | 1,024〜16 MiB |
| `deadlineMs` | 5,000 | 100〜60,000 |
| `maxDepth` | 16 | 1〜64 |
| `maxNodes` | 10,000 | 1〜1,000,000 |

**`maxBodyChunks`の既定**
- loopbackで1 MiBを送ると、chunkは17〜18個（約64 KiBずつ）だった。`fetch`で3回、生のsocketで1度に書いて3回、測った。
- 実際のネットワークでは、パケット（約1.4 KiB）ごとに読まれることもある。その場合は約720個になる。
- 既定は4,096とした。1 chunkの平均が256 Bまで下がっても通る。

**routeの登録**（誤りは`TypeError`）
- methodは`GET`・`POST`・`PUT`・`PATCH`・`DELETE`のどれか。
- pathは、固定の段と`:name`の段だけでできていること。
- 同じ(method, pattern)は登録できない。同じpathに合いうる違うpattern（例: `/a/:id`と`/a/b`）も登録できない（Honoとの判定のずれを作らない）。
  - 同じ位置の引数で名前だけが違うpattern（`/a/:id`と`/a/:name`）も、違うpatternとして拒否する。methodが違っても同じである。同じpatternを2つのmethodで使うことはできる。
- `GET`・`DELETE`はJSONの本文を持てない。
- queryの規則は`{ maxLength: 1〜8192 }`だけで、正規表現は受けない（S12）。

## 3. 試験

**`json.test.mjs`（4件）**
- 性質試験（400回）: 任意のJSONを、上限の内なら同じ値に解釈し、外なら拒否する。比較の相手は、解釈した値から数えた深さと値の数（参照ホストの数え方）である。
- 性質試験（300回）: 重複キーを、どこにあっても拒否する。キーを`\u`でエスケープしても同じ。兄弟のobjectの同じキーは通す。
- 境界: 深さ16は通り、17は拒否。値10,000は通り、10,001は拒否。キーは数えない。開き括弧100万個は、`JSON.parse`の前に拒否する。
- 不正なbytes（BOM・不正なUTF-8・符号化したサロゲート・未完・末尾のゴミ・`NaN`ほか）17例は、例外を投げずに拒否する。`"__proto__"`は自身のpropertyになる。

**`gateway.test.mjs`（14件）**
- サーバーは`@hono/node-server`（`serve`）を127.0.0.1に立てる。
- 正確なrequest targetとchunkを送るときは、`node:net`の生のsocketを使う。

| 試験 | 確かめること |
|---|---|
| 登録したroute | 200。ヘッダーはGatewayの4つだけ（Nodeの`date`・`connection`などを除く）。handlerへの入力はfrozenで、キーは6つ |
| 404・405 | 未登録のpath 4例は404。登録したpathの他のmethod 6例（`HEAD`・`OPTIONS`を含む）は405で、`Allow`つき。どれも認証もhandlerも動かない |
| 正規でないtarget | 生のsocketで14例が404（末尾の`/`・空の引数（`/v1/tickets/`）・`//`・`%74`・`%2F`・`;`・`%00`・大文字・`%C3%A9`・`:`・`@`・`%2e%2e`）。fragmentは400。URLの長さ2,048は通り、2,049は414 |
| 認証が先 | なしは401（`WWW-Authenticate: Bearer`）。`unavailable`は503。例外・形の違う結果は500で、本文に例外の内容がない。拒否された呼び手の不正な本文は、解釈せずに401 |
| query | 宣言したキー、`+`、UTF-8、長さちょうど8は通る。他の10例は400 |
| 本文の形（G06） | JSONの4つの書き方は通る。他の8つのContent-Typeは415（multipart・form・octet-stream・charsetの違いを含む）。`Content-Encoding`の3つ（gzip・identity・br）は415。本文のある`GET`（長さの宣言あり、chunked）は400 |
| ヘッダーのない本文 | `fetch(Request)`へ直接、本文のあるrequestを渡す（どちらのヘッダーもないことを確かめてから）。`DELETE`と`POST`で4例（文字列・stream・空のchunkの後の1 byte・`Uint8Array`）は400で、handlerは動かない。本文なし・空のstream・空の文字列は200。終わらないstreamは、締切300 msで503。adapterを通したPOST（本文なし、`Content-Length: 0`）は200 |
| 本文の大きさ（G03） | 宣言1 MiB+1は、本文を送る前に413。chunkedで64 KiBずつ1 MiB+1は413。ちょうど1 MiBは、宣言ありでもchunkedでも通る。strictでない9例は400 |
| chunkの数と締切（G03） | 上限8で、15 msずつ空けた1 byteのchunk 12個は413。同じbytesを1度に送れば通る。本文の途中で止まるclientは、締切300 msで503（250 ms以上2秒未満） |
| 答え（G06） | bytesの答えは、そのまま返す。handlerの404は通す。不正な答え17例（`toJSON`を持つ配列、入れ子の`toJSON`つき配列、配列のsubclassを含む）は500（`set-cookie`は出ない）。例外2例は500で、内容は出ない。締切を過ぎたhandlerは503になり、handlerは自分のsignalのabortを見る。遅れた答えは捨てる。記録は`kind`と`route`だけ |
| hostのlogの例外 | logが例外を投げても答えは変わらない。500のcorrelation IDは、handlerが受けたものと同じ |
| Honoとの一致 | 性質試験（400回）: ランダムなpath（`.`・`%41`・`:id`・空の段を含む）とmethod（`HEAD`・`OPTIONS`・小文字の`patch`を含む）で、statusは独立に求めた答えと一致する。`routing_mismatch`は一度も起きない |
| 設定 | 誤った設定29例は`TypeError`（引数の名前だけが違うpattern、同じmethodでも違うmethodでも、を含む）。同じpatternの2つのmethodと、境界の上限は受け付ける |
| 公開の形 | 定数は閉じていてfrozen。宣言にHonoの型がない |

## 4. 欠陥注入（`node scripts/fault-injection.mjs G1-02b --allow-dirty --json <file>`）

段は、build（`tsc -b packages/gateway`）→ `json.test` → `gateway.test`。baselineはpassした。35件すべてを検出した（等価なし）。#32〜#34は、PR #74のレビューの指摘を直した後に加えた。

| # | 欠陥 | 検出した段（失敗した試験の数） |
|---|---|---|
| 1 | pathの段に%を認める（decodeすれば正しいpath） | gateway.test（1） |
| 2 | 空の段（//・末尾の/）を認める | gateway.test（2） |
| 3 | 405でなく404にする | gateway.test（2） |
| 4 | HEADをHonoへ渡す（GETのhandlerが動く） | gateway.test（1） |
| 5 | URLの長さを検査しない | gateway.test（1） |
| 6 | queryの未宣言のキーを通す | gateway.test（1） |
| 7 | queryの同じキーを2回認める（後の値） | gateway.test（1） |
| 8 | 重なるroute（固定と引数）を登録できる | gateway.test（1） |
| 9 | 認証の前に本文を読む | gateway.test（4） |
| 10 | 認証の結果の形を検査しない（principalなしで通す） | gateway.test（1） |
| 11 | 認証の例外を503にする | gateway.test（1） |
| 12 | Content-Encodingを検査しない | gateway.test（1） |
| 13 | Content-Typeのcharsetを問わない | gateway.test（1） |
| 14 | 本文のないrouteで本文を拒否しない | gateway.test（1） |
| 15 | 宣言されたContent-Lengthを検査しない | gateway.test（1） |
| 16 | 読んだbytesの上限を外す | gateway.test（2） |
| 17 | chunkの数を数えない | gateway.test（1） |
| 18 | 締切で本文の読取りを止めない | gateway.test（2） |
| 19 | 不正なUTF-8を置換文字にする | json.test（1） |
| 20 | BOMを読み飛ばす | json.test（1） |
| 21 | 重複キーを検査しない | json.test（1） |
| 22 | キーをエスケープのまま比べる | json.test（1） |
| 23 | 深さの上限を1つ緩める | json.test（2） |
| 24 | node数にscalarを数えない | json.test（2） |
| 25 | handlerの答えのキーを検査しない（headersを通す） | gateway.test（1） |
| 26 | 答えのstatusを検査しない | gateway.test（1） |
| 27 | JSONでない値（NaN・Date）を通す | gateway.test（2） |
| 28 | 答えの大きさを検査しない | gateway.test（1） |
| 29 | bytesの答えがJSONかを検査しない | gateway.test（1） |
| 30 | handlerの例外の内容を応答に出す | gateway.test（2） |
| 31 | 締切の後もhandlerを待つ | gateway.test（1） |
| 32 | 引数の名前だけが違うpattern（/a/:idと/a/:name）を重なりとみなさない | gateway.test（1） |
| 33 | 本文のないrouteで、ヘッダーのない本文を読まない | gateway.test（1） |
| 34 | 配列のtoJSONを検査しない | gateway.test（1） |
| 35 | hostのlogの例外を止めない | gateway.test（1） |

**試験を書いた後に見つけたこと（3件）**
- **#15「宣言されたContent-Lengthを検査しない」:** 最初は等価（読んだbytesの上限が同じ413にする）として登録した。しかし検出された。宣言だけを送って待つclientに対して、宣言を見なければ、Gatewayは本文を待ち、締切で503を返す。読む前に止めることは、振る舞いの違いである。等価の印を外した。
- **#35「hostのlogの例外を止めない」:** 最初は見逃した。例外はHonoの`onError`が受け、同じ閉じた500を返すためである。違いはcorrelation IDだけだった（`onError`は新しいIDを作る）。500のcorrelation IDがhandlerの受けたものと同じであることを、試験に足した。
- **#2「空の段を認める」:** 1回目は、Honoとの一致の性質試験（ランダムなpath）でたまたま検出した。2回目は見逃した。空の引数（`/v1/tickets/`）を固定の例として足し、3回目は検出した。

**PR #74のレビュー（Codex）で見つかったこと（3件。直して、欠陥#32〜#34を加えた）**
- **引数の名前だけが違うroute:** `GET /a/:id`と`GET /a/:name`は、同じpathに合うのに登録できた。Gatewayの判定は後のroute、Honoは先のrouteを選ぶので、そのrouteは`routing_mismatch`の500になった。重なりの判定で、引数の名前も比べるようにした。
- **ヘッダーのない本文:** 本文のないrouteで、検査はヘッダー（`Transfer-Encoding`・`Content-Length`）だけを見ていた。`fetch(Request)`へ直接渡した`Request`は、どちらのヘッダーもなく本文を持てるので、handlerまで届いた。loopbackの試験は、adapterがヘッダーを付けるので、これを見ていなかった。§2のとおり、本文そのものを上限0 bytesで読むようにした。
- **配列の`toJSON`:** 答えの検査は、objectの`toJSON`だけを拒否していた。`toJSON`を持つ配列は通り、`JSON.stringify`がその関数を呼んで、検査した値と違うもの（例: 空の本文の200）を書いた。配列の`toJSON`とsubclassも拒否するようにした。

**欠陥#18で試験が終わらなかったこと**
- 締切で本文の読取りを止めない欠陥では、サーバーは本文を待ち続けて答えない。生のsocketの試験は、Nodeのrequest timeout（分の単位）まで待っていた。最初の欠陥注入に時間がかかったのは、このためである。
- 新しい試験（終わらないstreamを`fetch(Request)`へ渡す）を足すと、試験のプロセスが終わらなくなった。
- 生のsocketの補助に5秒の上限を、終わらないstreamの試験に2秒の上限を付けた。この欠陥は、待つ代わりに2件の失敗として検出される（約9秒）。

## 5. 配布（`pnpm run package:check`）

| 検査 | 結果 |
|---|---|
| tarball | `@accesskit/gateway`: 10ファイル、11,429 B。entryは`index`だけ |
| 依存の宣言 | `dependencies`は`hono` 4.13.23だけ。peerはない。`@hono/node-server`はdevDependencyだけで、消費者には入らない |
| 消費者の実行（`app.mjs`） | 次を確かめた。<br>・公開の名前（6個）<br>・`dist/index.js`・`route.js`・`json.js`へのdeep importを拒否する<br>・`fetch(Request)`だけで、200、`HEAD`は405と`Allow: GET`、`%74`は404、認証なしは401 |
| 消費者の型検査（lib `dom`） | ok。閉じたstatus以外の答え（302）と、`HEAD`のrouteは型エラーになる |
| 束（neutral platform） | `createGateway`の束は31,366 B、gzip 12,255 B。module 27で、取り込むのは`@accesskit/gateway`と`hono`だけ（MIT）。Honoのmiddleware・adapter・JSXのmoduleはない。helperは、`hono-base.js`自身がimportする`helper/route`だけ |
| 消費者のthird party | hono 4.13.23（MIT、NOTICEなし） |

最初の実行は、束の検査で失敗した（「`hono/dist/helper/route/index.js`を取り込む」）。このmoduleは、Honoのcore（`hono-base.js`）がimportするものである。束の許可は、helperのうちこの1つだけに限った。

## 6. 依存の差分（ADR-019）

- lockfileに足したのは次の2つだけで、ほかの解決は変わらない。
  - `hono@4.13.23`（`packages/gateway`のdependency）
  - `@hono/node-server@2.1.11(hono@4.13.23)`（`packages/gateway`のdevDependencyで、試験だけに使う）
- `pnpm install`では、66件すべてが14日ルール（`minimumReleaseAge`）を満たした。lifecycle scriptは動かさない（`--ignore-scripts`と`onlyBuiltDependencies: []`）。
- advisory・license・保守者は、G1-02aの記録のとおりである。

## 7. ADR-059から具体化したこと

ADR-059の決定（PO決定1〜4）は変えていない。

- **paramsはGatewayが取る（§2の改め）:** routeの引数は、Gatewayが正規のpathから自分で取り出す。`c.req.param()`（Honoのdecodeを通る）は使わない。
  - 正規のpathには`%`がないので、値は同じになる。
  - Honoは、dispatchだけをする。
- **認証は、hostの関数を必須にする（§7の前段）:** G1-02bでは、`authenticate(headers, signal)`を必須の関数として受ける。
  - G1-02cで、BearerのヘッダーとADR-058の結果から、この関数を作る部品を足す。
  - 認証のないrouteは、G1-02bの時点でも作れない。
- **Content-Encoding:** `identity`も含め、ヘッダーがあれば415にする（「なしだけ」）。
- **fragment:** request targetにfragmentがあれば400にする。Honoのquery解析には、fragmentの後を読むadvisoryがあった。
- **重なるroute:** 同じpathに合いうる違うpatternは、登録で拒否する。Gatewayの判定とHonoのrouterの判定がずれないようにするためである。
- **Node用adapterの振る舞い（@hono/node-server 2.1.11）:** Gatewayが見るURLは、adapterが作ったものである。
  - dot segment（`/a/../b`）は、adapterが`new URL`で解決してから渡す。Gatewayが見るのは解決した後のpathなので、そのpathで判定する（試験は200）。
  - `\`は、adapter自身が400にする。
  - 小文字の`patch`は、Nodeのparserが400にする。
- **同時数:** G1-02cで行う（ADR-059 §8のとおり）。

## 8. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `node --test packages/gateway/test/*.test.mjs` | 18/18 pass（json 4、gateway 14）。3回続けてpass |
| `node scripts/fault-injection.mjs G1-02b --allow-dirty --json <file>` | 35/35検出、baseline pass |
| `node --test test/scripts/check-boundaries.test.mjs` | 10/10 pass（`rootOnly`の試験を含む） |
| `pnpm test` | 615/615 pass（596件と、新しい19件）。boundaries ok（`gateway`を含む12パッケージ） |
| `pnpm run package:check` | exit 0（§5） |
| `pnpm audit` | No known vulnerabilities found |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | 29件OK |

## 9. 安全上の残余リスク

- **認証の中身:** G1-02bの認証は、hostの関数である。Bearerの検証（ADR-058）との接続は、G1-02cで行う。
- **同時数の上限がない:** G1-02cまで、同時のrequestの数に上限はない。参照ホストへの組込み（G1-02d）の前に入れる。
- **adapterの前処理:** pathのdot segmentの解決と、`\`の拒否は、adapter（またはホストの入口）の振る舞いに依存する。ホストが別のadapterを使うときは、そのadapterの扱いを確かめる必要がある。Gatewayの判定は、渡された`Request.url`の上では閉じている。
- **応答のbytes:** `{ status, bytes }`の答えは、fatalなUTF-8と`JSON.parse`で検査する。中身の形（DTO）は、handlerの責任である。
- **単独の保守者:** Honoとadapterの保守者は1人である（G1-02aの記録）。Honoの型は外に出していない。

## 10. 次

G1-02c: Bearerの認証（`Authorization`の形とADR-058の結果から`authenticate`を作る）と、同時数の上限。
