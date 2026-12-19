# G1-03b | upstreamの呼出し（`@accesskit/gateway/upstream`）

- 実施日: 2026-12-18 JST
- ブランチ: `g1/03b-upstream`（main `99fb016`の上）
- 位置付け: G1-03（Gatewayの非同期の境界: 最終の認可・締切・mock。G04・G05）の2つ目。ADR-060 §4（DOC-13でaccepted）の実装
- 受入（このdeltaの範囲）: G05の「許可した送り先だけ」と、G04の一部（締切とabortで呼出しを終え、abortを無視する相手の遅れた答えを読まずに捨てる）。`enforceRead`と合わせたG04（最終の検査・`'stale'`の読み直し）は、G1-03cで参照ホストの型と一緒に試験する
- 関係: ADR-060 §4と「G1-03bで実装したこと」、ADR-059（Gatewayのpathの規則・本文の読み方・`./json`）、05 §1、06 S13・S15、12 INV-14・INV-17、G1-03aの調査
- 環境: Node v26.13.0 / darwin-arm64（同梱のundici 8.12.2）、pnpm 12.23.0、TypeScript 6.0.3

## 1. 問題

Gatewayから外の相手（upstream）を呼ぶ部品がまだない。05 §1は、送り先を管理者が登録した相手に限り、URL・redirect・proxy・Hostを利用者に委ねず、content encodingは初期identityだけ、bytes・chunk・締切で制限することを求める。G1-03aの調査で、Node 26のfetchはgzipを自分で展開し（`Accept-Encoding: identity`を送っても、相手が無視すれば展開する）、redirectは`'manual'`で止められることが分かった。ADR-060 §4（DOC-13で提案どおり決定）は、これを`@accesskit/gateway/upstream`として作ると決めた。

## 2. 変更範囲

| ファイル | 中身 |
|---|---|
| `packages/gateway/src/upstream.ts`（新規） | `createUpstream`・`UPSTREAM_LIMITS`・`UNAVAILABLE_REASONS`・`USER_AGENT`と型（§3） |
| `packages/gateway/package.json` | `exports`に`./upstream`、description |
| `packages/gateway/test/upstream.test.mjs`（新規） | 試験19件（§4） |
| `scripts/check-boundaries.mjs` | gatewayの`clearedTimerIn`に`upstream.ts`を足した |
| `scripts/package-check.mjs` | gatewayのentryに`upstream`、束の検査`gateway-upstream` |
| `test/consumer/gateway.ts` | `./upstream`の型の検査 |
| `scripts/faults/G1-03b.mjs`（新規）、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（§5）と、一覧のIDの列 |
| `docs/adr/ADR-060-composed-routes-and-upstream.md` | 「G1-03bで実装したこと」、Verification evidence |
| `docs/adr/README.md` | 060の行の証跡 |

## 3. 実装

### 3.1 登録（`createUpstream`、誤りは`TypeError`）

- `endpoints`は名前（`^[a-z][A-Za-z0-9_-]{0,63}$`）ごとのendpointで、1つ以上。知らない項目があれば作らない（`query`・`headers`などを黙って捨てない）。
- `origin`は、`new URL(origin).origin`と同じ文字列だけ（path・query・userinfo・末尾の`/`・大文字のschemeは不可）。`https:`か、`internal: true`と明示した`http:`だけ。
- `method`は省略か`'GET'`だけ。
- `path`はGatewayのrouteと同じ`compilePath`（正規のsegmentと`:name`、名前の重複なし）。
- `contentType`は小文字の`application/json`か`…/…+json`（引数なし）。
- `statuses`は、`ok`が200〜299（204・205を除く）、`not_found`が404・410だけ。`ok`が1つ以上。3xxは登録できない。
- 上限（`UPSTREAM_LIMITS`）: `deadlineMs` 5,000（100〜60,000）、`maxBytes` 1 MiB（1,024〜16 MiB）、`maxChunks` 4,096（1〜1,048,576）、`maxDepth` 32（1〜64）、`maxNodes` 100,000（1〜1,000,000）。`createUpstream`の`limits`が既定を、endpointの`limits`がさらにそれを上書きする。

### 3.2 呼出し（`call(name, params, signal?)`）

- 登録にない名前と、パターンの引数と同じでない`params`（欠け・余り・文字列でない値）は、ホストのコードの誤りなので`TypeError`（rejectされたPromise）。
- 引数の値は、Gatewayのpathと同じ1つの正規のsegment（unreservedの文字、`.`・`..`でない、256文字まで）。外れれば**呼ばずに**`not_found`を返し、observeには`bad_param`と出す（行の有無と区別しない。503にすると、利用者の入力で503を起こせる）。
- 送るヘッダーは`Accept`（endpointのContent-Type）・`Accept-Encoding: identity`・`User-Agent: AccessKit-upstream`と、`credentials(name)`が返した`Authorization`だけ。fetchが自分で足すのは`host`・`connection`・`accept-language`・`sec-fetch-mode`（試験で確かめた）。
- `credentials`が投げる・ヘッダーの値でない（CR・LF・前後の空白・空・文字列でない）なら、呼ばずに`unavailable`（`credentials`）。
- `redirect: 'manual'`。3xxは表にないstatusとして`bad_status`。

### 3.3 答えの検査（この順）

1. status: 表にないものは`bad_status`。`not_found`は本文を読まずに`cancel`する。
2. `Content-Encoding`: なしか`identity`だけ。他は本文を読まずに`encoding`。
3. Content-Type: 登録した型と、引数はUTF-8のcharsetだけ。他は`bad_type`。
4. 宣言のContent-Length: 数字でない・`maxBytes`を超えるなら、1度も読まずに`too_large`。
5. 本文: Gatewayの`readBody`（G1-02b）で、読んだbytes（fetchが展開した後）とchunkの数を数え、上限で`cancel`する。`too_large`。
6. `parseStrictJson`（`./json`、endpointの`maxDepth`・`maxNodes`）。`bad_json`。

### 3.4 締切とabort

- 締切は`AbortController`と`setTimeout`（理由は`TimeoutError`のDOMException）で、呼出しの終わりに`finally`で`clearTimeout`する（Gatewayの締切と同じ形。`check-boundaries`の`clearedTimerIn`）。
- fetchに渡すsignalは、呼出し側のsignalと締切の`AbortSignal.any`。
- `credentials`とfetchは、そのsignalと競争させる（`unlessAborted`）。abortで待つのをやめ、相手が後でResponseを返せば、その本文を`cancel`する（G04: abortを無視する相手の答えを読まない）。本文の読取りは`readBody`がsignalで`cancel`する。
- 結果: 呼出し側のsignalがabortしていれば`aborted`（理由が`TimeoutError`でも。Gatewayの締切は呼出し側のもの）、そうでなく締切なら`deadline`。呼ぶ前にabortしていれば、`credentials`も呼ばない。

### 3.5 結果とobserve

- 結果は凍結した閉じた形で、`call`は投げない（§3.2の`TypeError`を除く）: `ok`（`value`）・`not_found`・`unavailable`（`reason`）・`deadline`・`aborted`。
- `reason`は`bad_status`・`encoding`・`bad_type`・`too_large`・`bad_json`・`network`・`credentials`。fetchの例外、Responseでない値、本文の読取りの誤りは`network`。
- observeには`{ endpoint, outcome }`だけ（`outcome`は結果の種類、`unavailable`ならその理由、または`bad_param`）。URL・引数・本文・エラーの文は出さない。observeの例外は無視する。

## 4. 試験（`packages/gateway/test/upstream.test.mjs`、19件）

loopbackの`node:http`のserverに、Node 26のglobalの`fetch`で呼ぶ。serverが受けたものが送ったもの、fetchが返したものが答えである。実のserverで作れない場合（abortを無視する相手、多くのchunk、投げるfetch、読まれたかの数）は、fetchを注入した。

| 試験 | 確かめたこと |
|---|---|
| 要求は登録したものだけ | GET、パターンのpath、`Accept`・`Accept-Encoding: identity`・固定の`User-Agent`・ホストの`Authorization`。他はfetchが足す4つだけ。結果は凍結、observeは`ok`、`credentials`は名前だけを受ける |
| credentials | なければ`Authorization`なし。CR・LFを含む値・空・前の空白・数・同期と非同期の例外は、呼ばずに`credentials` |
| 引数 | 空・`.`・`..`・`a/b`・`%2e%2e`・`?`・`#`・空白・非ASCII・`@`・257文字は、呼ばずに`not_found`（observeは`bad_param`）。unreservedの全種と256文字は呼ぶ |
| 名前と引数の誤り | 登録にない名前、引数の欠け・余り・大文字違い・数・null・配列、AbortSignalでないsignalは`TypeError`。呼ばない |
| status | 404は`not_found`。別のserverへの302は`bad_status`で、そのserverは呼ばれない。500・表にない201は`bad_status`。201を表に足せば`ok` |
| Content-Encoding | gzip（展開すれば約100 KB）とbrは`encoding`で、`TextDecoder.decode`は0回。`identity`は`ok` |
| Content-Type | `application/json`、charset=utf-8（大文字・引用符も）は`ok`。`text/html`・latin1・他の引数・なし・別の`+json`は`bad_type`。`application/problem+json`を登録すれば、その型だけが`ok` |
| 大きさ（server） | 宣言1,025（上限1,024）とchunkedの1,026 bytesは`too_large`、ちょうど1,024は`ok` |
| 宣言の長さは読む前 | 宣言1,025のResponse（注入）で、streamの`pull`は0回、`cancel`された |
| 大きさ（注入） | 300 B×5（上限1,024）は`too_large`。chunk 11個（上限10）は`too_large`、10個は`ok` |
| strict JSON | 重複キー・不正なUTF-8・BOM・途中で切れた本文・深さ5（上限4）・node 6（上限5）は`bad_json` |
| 締切 | 1.5秒後に答える相手と、本文の途中で止まる相手は、`deadlineMs` 100で`deadline`（1秒未満） |
| 呼出し側のsignal | abort済みなら呼ばず、`credentials`も呼ばない。途中のabort（理由`TimeoutError`でも）は`aborted`で、相手の接続は500 ms以内に閉じる |
| G04: abortを無視する相手 | signalを見ないfetchでも`deadline`で終わり（1秒未満）、後で来たResponseの本文は`cancel`された |
| 止まったcredentials | 締切で`deadline`、呼出し側のabortで`aborted` |
| 投げない | 閉じたportは`network`。同期・非同期の例外、Responseでない値は`network`。observeの例外は結果を変えない |
| observe | `{ endpoint: 'article', outcome: 'ok' }`だけで凍結。`UNAVAILABLE_REASONS`の列 |
| timerを残さない | `deadlineMs` 60,000で20回。`process.getActiveResourcesInfo()`の`Timeout`の数は前と同じ |
| 登録 | §3.1に外れる36通り（http:、originの形、method、path、型、status、上限、知らない項目）と、名前・空のendpoints・fetchなし・credentials・observe・上限の誤りは`TypeError`。port・`internal`・203・410は受ける |

## 5. 欠陥注入

### 5.1 G1-03b（`node scripts/fault-injection.mjs G1-03b --allow-dirty --json <file>`）

段は、build（`tsc -b packages/gateway`）→ `upstream.test`（`--test-timeout=30000`）。baselineはpassした。32件のすべてを検出した。等価はない。

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | `http:`を`internal`なしで許す | 検出（upstream.test） |
| 2 | `origin`がURLの書く形かを見ない | 検出（upstream.test） |
| 3 | `GET`以外のmethodを許す | 検出（upstream.test） |
| 4 | 3xxをokとして登録できる | 検出（upstream.test） |
| 5 | JSONでない型を登録できる | 検出（upstream.test） |
| 6 | 知らない項目を登録で黙って捨てる | 検出（upstream.test） |
| 7 | redirectに従う | 検出（upstream.test） |
| 8 | `Accept-Encoding: identity`を送らない | 検出（upstream.test） |
| 9 | 固定の`User-Agent`を送らない | 検出（upstream.test） |
| 10 | 引数が1つのsegmentかを見ない | 検出（upstream.test） |
| 11 | 引数の長さに上限がない | 検出（upstream.test） |
| 12 | `credentials`の値を検査しない | 検出（upstream.test） |
| 13 | abort済みでも`credentials`を呼ぶ | 検出（upstream.test） |
| 14 | 表にないstatusも受ける | 検出（upstream.test） |
| 15 | `Content-Encoding`を見ない | 検出（upstream.test） |
| 16 | `br`だけを拒否する | 検出（upstream.test） |
| 17 | `Content-Type`を見ない | 検出（upstream.test） |
| 18 | UTF-8以外のcharsetを許す | 検出（upstream.test） |
| 19 | 宣言の`Content-Length`を見ない | 検出（upstream.test） |
| 20 | 読んだbytesを数えない | 検出（upstream.test 2件） |
| 21 | chunkの数を数えない | 検出（upstream.test） |
| 22 | JSONの深さとnode数にendpointの上限を使わない | 検出（upstream.test） |
| 23 | 本文を`JSON.parse`だけで解釈する | 検出（upstream.test） |
| 24 | 締切のtimerを消さない | 検出（upstream.test） |
| 25 | 締切のtimerがabortしない | 検出（upstream.test 3件） |
| 26 | 呼出し側のsignalをfetchに渡さない | 検出（upstream.test） |
| 27 | fetchをabortと競争させない | 検出（upstream.test 2件） |
| 28 | 遅れて来た答えの本文をcancelしない | 検出（upstream.test） |
| 29 | 呼出し側のabortを締切と呼ぶ | 検出（upstream.test 2件） |
| 30 | observeの例外が呼出しを壊す | 検出（upstream.test） |
| 31 | fetchの例外を投げる | 検出（upstream.test） |
| 32 | `./upstream`を出さない | 検出（upstream.test） |

### 5.2 1回目の実行で分かったこと

1回目は、#27「fetchをabortと競争させない」で止まった。G04の試験と止まったcredentialsの試験が、呼出しを待ち続けて`--test-timeout`で打ち切られ、`node --test`はそれを失敗ではなく取消し（`ℹ fail 0`）と数えるので、runnerは段を実行できなかったと扱った。2つの試験を、2秒で答えがなければ`'hung'`として失敗するように改め、全件を回し直した（上の表）。止まった時点で、元のソースは戻っていた。

## 6. その他の検証

| コマンド | 結果 |
|---|---|
| `pnpm test` | 681/681 pass（typecheck、生成物の検査、`check:boundaries`、欠陥注入の一覧の試験を含む。G1-02dの後は662） |
| `pnpm package:check` | exit 0、failuresなし |
| tarball | `@accesskit/gateway`: 14ファイル、22,659 B（G1-02dで15,091 B）。entryは`index`・`json`・`upstream` |
| 束（neutral platform） | `./upstream`の束（`gateway-upstream`）は10,367 B、gzip 3,958 B。module 4（`dist/upstream.js`・`json.js`・`body.js`・`route.js`）で、Honoもネットワークのmoduleも含まない。`createGateway`の束は32,666 B（gzip 12,740 B）、`./json`は1,720 B（gzip 864 B）で、どちらも変わらない |
| 消費者 | `test/consumer/gateway.ts`の型検査: `globalThis.fetch`を渡せる。結果の閉じた和を`switch`で尽くせる。`method: 'POST'`と`statuses`の`'follow'`は型の誤り |
| `pnpm audit` | No known vulnerabilities found |
| `git diff --check` | 問題なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | 29件OK |

PostgreSQLの試験（`pnpm run test:postgres`）は実行していない。このdeltaは、PostgreSQLを使う部品と参照ホストを変えていない。

## 7. 依存差分

なし。外部の依存は増えない（fetchはホストが渡す）。`package.json`の変更は`exports`とdescriptionだけで、lockfileは変わらない。

## 8. 安全上の残余リスク

- **名前解決とネットワークの出口:** 登録したoriginの名前が、loopback・metadata・privateのアドレスに解決されることは検査しない（配置の要件。05 §1、ADR-060 §4）。
- **Content-Lengthより長い本文:** fetchは宣言の長さで黙って切る（G1-03a §3）。切った結果が正しいJSONになる相手の誤りは見つけられない。相手は登録したものだけである。
- **proxy:** `NODE_USE_ENV_PROXY`を運用者が設定すれば、fetchは環境変数のproxyを使う。利用者には委ねていない（G1-03a §3）。
- **注入したfetch:** ホストが`redirect`・`signal`・ヘッダーを無視するfetchを渡せば、それに従う。部品は、答えの側の検査（status・encoding・型・上限・締切との競争）で守る。
- **JWKSの取得は`Content-Encoding`を見ない（G1-03a §6）:** このdeltaでは直さない。JWKSの要求は`Accept-Encoding`を固定していないので、fetchの既定（`gzip, deflate`）を送り、IdPが正しくgzipで答えることがあるためである。扱いはADR-058の改めとして分け、[DOC-14](DOC-14-jwks-encoding.md)で案A（`Accept-Encoding: identity`を送り、identityだけを受ける）に決まった。実装はG1-01eで行う。

## 9. 次

- G1-03c: `@accesskit/facade`の`readRoute`・`upstreamLoad`・`fixedRoute`、Gatewayの印（ADR-060 §2）と観測の口（§6）、参照ホストのチケットのGETとupstreamの型（G04、DOC-10 (a)・(b)、M-2(3)）。
