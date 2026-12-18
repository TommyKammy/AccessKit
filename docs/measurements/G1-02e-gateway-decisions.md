# G1-02e | Gatewayの締切のtimer、答えの検査の順、DOC-10の決定の実装

- 実施日: 2026-12-18 JST
- ブランチ: `g1/02e-gateway-decisions`（main `6e868e4`の上）
- 位置付け: 外部レビューの指摘H-2の2とM-2(1)（[DOC-09](DOC-09-external-review.md) §4.4）と、[DOC-10](DOC-10-gateway-amendment.md)の決定(b)〜(d)の実装。G1-02dの前に置くdeltaの4つ目である。(a)の層はG1-03で作る。
- 関係: ADR-059 §4・§5・§6と「G1-02eで実装したこと」、05 §1、12 INV-01・INV-14・INV-17
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、hono 4.13.23、@hono/node-server 2.1.11（試験だけ）

## 1. 問題

- **締切のtimerが残る（H-2の2）:**
  - Gatewayは、要求の締切を`AbortSignal.timeout(deadlineMs)`で作っていた。
  - このtimerは、要求が締切の前に終わっても消えない。締切の時刻になると、終わった要求のsignalがabortする。要求が多いと、締切の間（既定5秒）timerが積み上がる。
- **答えの大きさの検査が後（M-2(1)）:**
  - `bytes`の答えは、コピーし、UTF-8でdecodeし、`JSON.parse`してから、大きさを見ていた。大きすぎる`bytes`でも、全体を解釈していた。
  - `body`の答えも、`JSON.stringify`とencodeの後で大きさを見ていた。
- **DOC-10の決定:**
  - (b) 200と201の答えに、閉じた`etag`を許す。
  - (c) JSONの検査を`@accesskit/gateway/json`で出す。
  - (d) エラーの`code`を参照ホストに揃える。

## 2. 変更範囲

| ファイル | 内容 |
|---|---|
| `packages/gateway/src/index.ts` | 締切のtimer、答えの大きさの検査の順、`etag`、エラーの`code` |
| `packages/gateway/src/json.ts` | `./json`のentryとして、引数の型と上限の検査 |
| `packages/gateway/package.json` | `exports`に`./json`。description |
| `packages/gateway/test/answer.test.mjs`（新規） | 試験9件（§4.1） |
| `packages/gateway/test/json.test.mjs` | 試験1件（§4.2） |
| `packages/gateway/test/gateway.test.mjs`・`bearer.test.mjs` | `code`を`unauthenticated`・`internal_error`に改めた |
| `scripts/check-boundaries.mjs`・`test/scripts/check-boundaries.test.mjs` | `clearedTimerIn`の規則と試験1件（§3.1） |
| `scripts/package-check.mjs` | gatewayのentryに`json`。束`gateway-json`（§6） |
| `test/consumer/app.mjs`・`gateway.ts` | 消費者の実行と型検査（§6） |
| `scripts/faults/G1-02e.mjs`（新規） | 欠陥注入の一覧（§5） |
| `scripts/faults/G1-02b.mjs` | 2件の置換の元の文を、新しい`answerOf`に合わせた（§5.2） |
| `test/scripts/fault-injection.test.mjs` | 一覧の名前に`G1-02e`を足した |
| `docs/adr/ADR-059-hono-gateway.md`・`docs/adr/README.md` | 「G1-02eで実装したこと」、Verification evidence |

## 3. 実装

### 3.1 締切

- `run`は、`AbortController`と`setTimeout(() => controller.abort(), deadlineMs)`で締切を作る。要求のsignalは、`AbortSignal.any([request.signal, controller.signal])`である。
- 答えを作り終えたら、`finally`で`clearTimeout`する。401・400などの早い答えでも消す。
- 締切を過ぎた要求は、今までどおり503で、handlerのsignalはabortする。
- `check-boundaries`の規則:
  - gatewayの`src/index.ts`は、`deadlineIn`（`AbortSignal.timeout`だけ）から、新しい`clearedTimerIn`に替えた。
  - `clearedTimerIn`のファイルは、`setTimeout`だけを使える。`setInterval`・`setImmediate`・`AbortSignal.timeout`は違反である。`setTimeout`を使うなら、同じファイルに`clearTimeout`の呼出しが要る。
  - 名前を挙げていないファイルは、今までどおりtimerを使えない。

### 3.2 答えの大きさ

- `bytes`: `byteLength`が`maxResponseBytes`を超えれば、コピー・decode・`JSON.parse`の前に500。
- `body`: `JSON.stringify`の文字列の長さ（UTF-16のcode unit）が`maxResponseBytes`を超えれば、encodeの前に500。
  - UTF-8のbytesの数は、code unitの数より少なくならない（BMPの1 unitは1〜3 bytes、surrogate pairの2 unitは4 bytes）。そのため、この検査で正しい答えを拒否することはない。
  - 長さが上限の内でも、encodeしたbytesが上限を超えれば、今までどおり500。
- どちらも`answer_invalid`をログに渡す。

### 3.3 `etag`

- 答えに`etag`のキーがあれば、次をすべて満たさなければ500（`answer_invalid`）にする。
  - 値が文字列で、`%x21 / %x23-7E`の1〜256文字（`/^[\x21\x23-\x7e]{1,256}$/`）。
  - statusが200か201。
- キーがあって値が`undefined`の答えも500にする。キーの集合は、今までどおり閉じている（`{status, body}`・`{status, bytes}`に`etag`を足したものだけ）。型も`exactOptionalPropertyTypes`の下で`undefined`を許さない。
- Gatewayは`ETag: "<値>"`（強いETag）を付ける。他のヘッダーは今までどおり付けさせない。
- `If-Match`・`If-None-Match`は読まない。304・412はGatewayが作らない。
- 正規表現は外に出さない。共有した`RegExp`は、持ち手が`RegExp.prototype.compile`で変えられるためである。

### 3.4 エラーの`code`

- `ERROR_CODES`の401を`unauthenticated`、500を`internal_error`にした。他の7つは変わらない。
- 401の`WWW-Authenticate: Bearer`は残した。

### 3.5 `@accesskit/gateway/json`

- `exports`に`./json`（`dist/json.js`・`dist/json.d.ts`）を足した。出すのは`parseStrictJson`・`withinJsonLimits`と型（`JsonValue`・`JsonLimits`・`JsonResult`）。
- `json.ts`は他のmoduleをimportしない。束は`dist/json.js`の1 moduleだけである（§6）。
- 公開の関数になったので、引数を検査する。
  - `parseStrictJson`の`bytes`は`Uint8Array`、`withinJsonLimits`の`text`は文字列。違えば`TypeError`。
  - 上限は、整数の`maxDepth`（1〜64）と`maxNodes`（1〜1,000,000）。Gatewayの`limits`と同じ範囲である。違えば`TypeError`。
  - 上限は1回だけ読み、凍結した値で走査する。getterで値を変えても、検査を広げられない。
- Gatewayの中の呼出しも同じ関数を通る（`limits`は`createGateway`で検査済み）。
- 参照ホストの`hasDuplicateKeys`の置換えは、G1-02dで行う（ADR-059 §5）。

## 4. 試験

### 4.1 `packages/gateway/test/answer.test.mjs`（新規、9件）

`fetch(Request)`を直接呼ぶ。serverは使わない。

| 試験 | 確かめたこと |
|---|---|
| 締切の前に終わった要求はtimerを残さない | `deadlineMs` 100。200の要求と401の要求のsignal（`authenticate`とhandlerが受けたもの、3つ）は、250 ms後もabortしていない |
| 締切は今までどおり要求を終える | 1.5秒後に答えるhandlerは、100 msで503。そのsignalはabortしている（timerがabortしない誤りでも、試験は止まらずに失敗する） |
| 答えた要求のtimerは残らない | `deadlineMs` 60,000で20回。`process.getActiveResourcesInfo()`の`Timeout`の数は、前と同じ |
| 大きすぎる`bytes`は、コピーとdecodeの前に500 | 1,025 bytes（上限1,024）で、`TextDecoder.prototype.decode`の呼出しは0回。ちょうど1,024 bytesの答えは、decodeを1回通って200 |
| 長すぎる`body`は、encodeの前に500 | 2,000文字の文字列で、`TextEncoder.prototype.encode`が受けたのはエラーの本文（1,024未満）だけ。`é`×600（1,202 bytes）はencodeの後で500、`é`×511（ちょうど1,024 bytes）は200 |
| 200・201の`etag`は強い`ETag`で送られる | `v-1`・`W/x`・bytesの答え・`!`×256・`#~`。ヘッダーは基本の4つと`etag`だけ。キーがなければ`ETag`はない |
| 閉じていない`etag`、他のstatusの`etag`は500 | 404・409、空、`"`を含む、引用符つき、空白、非ASCII、改行、`0x7f`、257文字、`undefined`、数、`String`のobject、他のキーつき、本文のない答え。どれも`ETag`なしで`internal_error`、ログは`answer_invalid` |
| `If-Match`・`If-None-Match`を読まない | 一致・不一致・`*`のどれでも200と本文 |
| 401は`unauthenticated`、500は`internal_error` | 401には`WWW-Authenticate: Bearer`。500の本文に例外の内容はない |

### 4.2 `packages/gateway/test/json.test.mjs`（4件 → 5件）

| 試験 | 確かめたこと |
|---|---|
| `./json`は公開のentry（新規） | `@accesskit/gateway/json`の名前は`parseStrictJson`と`withinJsonLimits`だけで、`dist/json.js`と同じ関数。`bytes`・`text`の型の違い、上限の欠け・範囲外・小数・文字列・`NaN`は`TypeError`。範囲の端（1・64、1・1,000,000）は受ける。getterの上限は1回だけ読まれ、2回目の値で検査が広がらない |

### 4.3 既存の試験

- `gateway.test.mjs`と`bearer.test.mjs`の`code`の期待値（`unauthorized`・`internal`）を、`unauthenticated`・`internal_error`に改めた。他の期待値は変えていない。
- `check-boundaries.test.mjs`に、`clearedTimerIn`の試験1件を足した（`setTimeout`と`clearTimeout`は可、`clearTimeout`のない`setTimeout`・他のファイル・`setInterval`・`setImmediate`・`AbortSignal.timeout`・時計は違反）。

## 5. 欠陥注入

### 5.1 G1-02e（`node scripts/fault-injection.mjs G1-02e --allow-dirty --json <file>`）

段は、build（`tsc -b packages/gateway`）→ `answer.test` → `json.test` → `gateway.test`。baselineはpassした。21件のすべてを検出した。等価はない。

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | 締切のtimerを消さない | 検出（answer.test 2件） |
| 2 | 締切に`AbortSignal.timeout`も使う | 検出（answer.test） |
| 3 | 締切のtimerがabortしない | 検出（answer.test） |
| 4 | `bytes`の大きさをコピーと解釈の後で見る | 検出（answer.test） |
| 5 | 本文の長さをencodeの前に見ない | 検出（answer.test） |
| 6 | encodeした本文の大きさを見ない | 検出（answer.test） |
| 7 | `etag`を200・201以外にも許す | 検出（answer.test） |
| 8 | `etag`の文字を検査しない | 検出（answer.test） |
| 9 | `etag`に引用符を許す | 検出（answer.test） |
| 10 | `etag`の長さに上限がない | 検出（answer.test） |
| 11 | `etag`に空を許す | 検出（answer.test） |
| 12 | `etag`の型を検査しない | 検出（answer.test） |
| 13 | `ETag`を引用符なしで送る | 検出（answer.test） |
| 14 | `ETag`を送らない | 検出（answer.test） |
| 15 | 401の`code`を`unauthorized`に戻す | 検出（answer.test） |
| 16 | 500の`code`を`internal`に戻す | 検出（answer.test 3件） |
| 17 | `./json`を出さない | 検出（json.test） |
| 18 | 上限の範囲を検査しない | 検出（json.test） |
| 19 | 上限を2回読む | 検出（json.test） |
| 20 | `bytes`の型を検査しない | 検出（json.test） |
| 21 | `text`の型を検査しない | 検出（json.test） |

### 5.2 既存の一覧

- G1-02bの2件は、置換の元の文が`answerOf`の変更で変わったので、合わせた。
  - 「handlerの答えのキーを検査しない」: 元の文を`exactKeys(answer, keys('body'))`にした。
  - 「答えの大きさを検査しない」: 大きさの検査が3か所になったので、3つとも外す欠陥にした（欠陥の意味は同じ）。
- G1-02b: 35/35を検出した。
- G1-02c: 22/22を検出した。

## 6. その他の検証

| コマンド | 結果 |
|---|---|
| `pnpm test` | 644/644 pass（typecheck、生成物の検査、`check:boundaries`を含む） |
| `pnpm package:check` | exit 0、failuresなし |
| tarball | `@accesskit/gateway`: 12ファイル、14,958 B（G1-01dで13,620 B）。entryは`index`と`json` |
| 束（neutral platform） | `createGateway`の束は32,604 B、gzip 12,705 B（G1-01dで12,403 B）。module 27、`@accesskit/gateway`と`hono`だけ（MIT）。`./json`の束（`gateway-json`）は1,720 B、gzip 864 B。module 1（`dist/json.js`）で、Honoを含まない |
| 消費者 | `@accesskit/gateway/json`が消費者の`node_modules`に解決される。実行: 200の`etag`が`"v-7"`、401の`code`が`unauthenticated`、`./json`の重複キーと深さ。型検査: `etag`は文字列で、`undefined`と数は型の誤り。`JsonLimits`・`JsonResult`を使える。`dist/json.js`の直接のimportは今までどおり拒否される |
| `pnpm audit` | No known vulnerabilities found |
| `git diff --check` | 問題なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | 29件OK |

## 7. 依存差分

なし。`package.json`の変更は`exports`とdescriptionだけで、lockfileは変わらない。

## 8. 安全上の残余リスク

- **段の合成はまだない:** 認可・投影・DLP・最終の検査の段を必須にする層は、G1-03で作る（DOC-10 (a)）。それまでは、ホストのhandlerの書き方に頼る。
- **`etag`の値はhandlerが選ぶ:** 認可したversionと違う値を返す誤りは、Gatewayでは見つけられない。G1-03の層で、`enforceRead`の証跡のversionから作る。
- **締切の後も動くホストの関数:** signalを無視するhandlerは、503の後も動き続ける（同時数の枠も持ち続ける。G1-02c）。timerはその間も残らない。
- **`clearedTimerIn`の規則は字面の検査:** `clearTimeout`の呼出しがあることは見るが、すべての経路で消すことは見ない。それは試験（§4.1）と欠陥注入（§5.1の#1）で確かめた。

## 9. 次

- DOC-11（DOC-09 §4.5）: ADR-055の改め案。一覧の行を、保護と出力のDLPへどうつなぐか。
- I3-04d、G1-02d（参照ホストの`hasDuplicateKeys`を`@accesskit/gateway/json`に置き換えることを含む）。
