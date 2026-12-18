# DOC-10 | ADR-059の改め案（Gatewayの責務・`ETag`・JSONの検査の渡し方・エラーの`code`・dot segmentの文）

- 実施日: 2026-12-18 JST
- ブランチ: `doc/10-gateway-amendment`（main `56a9734`の上）
- 位置付け: 外部レビューの指摘H-1とM-2(2)（[DOC-09](DOC-09-external-review.md) §3・§4.3）。G1-02dの前に置くdeltaの3つ目である。
- 成果: [ADR-059](../adr/ADR-059-hono-gateway.md)の「改め案（DOC-10、2026-12-18 PO決定）」。POは(a)〜(d)をすべて提案どおりに決めた（§4）。ADR-059の§3・§5・§6・Compatibilityの文を、決定と(e)の訂正に合わせて改めた。
- しなかったこと: コード・契約は変えていない（実装はG1-02e、(a)の層はG1-03）。ADR-059のPO決定1〜4は変えていない。
- 環境: Node v26.13.0 / darwin-arm64

## 1. 問題

- **H-1:** Gatewayの責務が、05 §1とADR-059 §3より狭い。
  - routeの登録に、認可・DLPの段がない。
  - 答えに`ETag`を載せられない。
  - `parseStrictJson`を外に出していない。
  - エラーの`code`が、参照ホストとGatewayで違う。
- **M-2(2):** §3の「`.`・`..`の段は認めない」は、`fetch(Request)`では働かない。

## 2. 調べたこと（コードを読んで確かめた）

### 2.1 段の置き場所（(a)）

- **Gateway:** `GatewayRoute`の項目は、`method`・`path`・`body`・`query`・`handle`だけである。答えは`{ status, body }`か`{ status, bytes }`だけで、他のキーは500（`answer_invalid`）。
- **参照ホスト:** 単一のGETのhandler（`readItem`）は、`enforceRead`を1回呼ぶ。この1回で、読込み（`load`）・認可・投影（read profile）・出力のDLP・最終の検査（policy・epoch・versionと、ホストの認可とのAND）を行う。`deliver`のときだけ、`ProtectedResponse`のbytesを200で返す。
- **`ProtectedResponse`には印がない:** contracts/11 §3は「trusted host code内の誤用防止であり、暗号的保証ではない」とする。`@accesskit/protector-json`は、本物かを外から確かめる関数を出していない。そのため、Gatewayが「200の本文は`ProtectedResponse`だけ」と検査しても、形の検査にとどまる。
- **writeと一覧の答えは組み合わせ:**
  - PATCHの答えは、receiptと、再認可した項目のbytesの組（`{"receipt": ..., "item": ...}`）である。
  - 一覧の答えは、行ごとの項目と`nextCursor`の組である。行の保護は、DOC-11で決める。
  - したがって、「200の本文は1つの`ProtectedResponse`」という単純な形では、すべてのrouteを表せない。
- **計画:** パックのG1-03は「Gateway非同期境界: 最終認可・deadline・mock（G04・G05）」である。upstreamの呼出しと最終の認可は、もともとG1-03にある。

これらから、案2（段の合成はG1-03の層で必ず行い、Gatewayはその層が作ったrouteを受ける）を提案した。案1は、G1-02dの前に、read・write・一覧・upstreamの形をすべてGatewayの中で決めることになる。案3は、05 §1の「必須」を守る仕組みがない。

### 2.2 `ETag`（(b)）

- 参照ホストは、単一のGETの200と、PATCHの200（項目を返すとき）に、`ETag: "<version>"`を付ける。versionは、認可して最終の検査で確かめた時点のものである。
- クライアントは、それをPATCHの`expectedVersion`として送る（I1-04）。参照ホストは`If-Match`を読まない。
- versionは、`@accesskit/core`の`isOpaqueToken`（見えるASCII、1〜256文字）を通る値である。RFC 9110の`etagc`は`"`（0x22）を含まないので、`ETag`にできるのは`"`を除いた値である。参照ホストのversionは整数である。

### 2.3 JSONの検査の渡し方（(c)）

- `parseStrictJson`と`withinJsonLimits`は、`packages/gateway/src/json.ts`にある。Honoはimportしていない。`package.json`の`exports`は`.`だけなので、外からは使えない。
- 参照ホストの`hasDuplicateKeys`（`policy.mjs`）は、2か所で使われている。
  - HTTPの本文（`host.mjs`の本文の読取り）。
  - 保存したpolicy文書の読込み（`documentOf`）。こちらは深さ・値の数の上限を使っていない。

### 2.4 エラーの`code`（(d)）

参照ホスト（`examples/reference-host/src/*.mjs`）とGateway（`ERROR_CODES`）の`code`を、statusごとに数えた。

| status | 参照ホスト | Gateway |
|---|---|---|
| 400 | `bad_request`（ほかにroute固有の`invalid_cursor`・`invalid_policy`） | `bad_request` |
| 401 | `unauthenticated` | `unauthorized` |
| 404 | `not_found` | `not_found` |
| 405 | `method_not_allowed` | `method_not_allowed` |
| 409 | `operation_conflict`・`version_conflict`（route固有） | （handlerの本文） |
| 413 | `payload_too_large` | `payload_too_large` |
| 414 | `uri_too_long` | `uri_too_long` |
| 415 | `unsupported_media_type` | `unsupported_media_type` |
| 500 | `internal_error` | `internal` |
| 503 | `unavailable` | `unavailable` |

- 違うのは401と500の2つだけである。
- 参照ホストの試験は、401と500の`code`の文字列を直接は確かめていない（`examples/reference-host/test`をgrepした）。Gatewayの試験（`packages/gateway/test`）では、`unauthorized`か`'internal'`を含む行が13行ある。
- contracts/11 §4は「HTTP 401は認証不成立」「レスポンスの外部契約は`code`と`correlationId`を基本」とする。`code`の値そのものは決めていない。

## 3. URLの正規化（(e)、実行して確かめた）

`node -e`で、`new Request('http://h' + path).url`を見た（Node v26.13.0）。

| 渡したpath | `Request.url`のpath |
|---|---|
| `/v1/a/../b` | `/v1/b` |
| `/v1/./a` | `/v1/a` |
| `/v1/%2e%2e/a` | `/a` |
| `/v1/.%2e/a` | `/a` |
| `/v1/%2E/a` | `/v1/a` |
| `/v1//a` | `/v1//a` |
| `/v1/a\b` | `/v1/a/b` |
| `/v1/ä` | `/v1/%C3%A4` |
| `/v1/a b` | `/v1/a%20b` |

- WHATWG URLは、`%2e`の形も含めてdot segmentを解決し、`\`を`/`にする。Gatewayが見るのは、その後のpathである。
- そのため、§3の「`.`・`..`の段は認めない」は、`fetch(Request)`では起こらない。`%`・`//`は残るので、Gatewayの検査で404になる。
- @hono/node-server 2.1.11は、`\`を自身で400にし、dot segmentは`new URL`で解決してから渡す（G1-02bの記録で確かめた）。

### 影響

- Gatewayの中だけを見れば、越権にはならない。解決した先も、登録したrouteのどれかであり、すべてのrouteは認証を通る。
- ただし、前段（Ingress・proxy）が生のrequest targetで許可を判定し、Gatewayが解決したpathで判定すると、2つがずれる（例: 前段は`/v1/public/%2e%2e/admin`を`/v1/public/`以下として通し、Gatewayは`/v1/admin`として扱う）。
- そこで、改め案(e)は、文を訂正し、「生のrequest targetでの拒否はadapterか前段の要件。前段はGatewayと違うpathで許可を判定しない」を配置の要件として書く。

## 4. POの決定

ADR-059「改め案」の各項に、案とトレードオフを書いた。2026-12-18、POは(a)〜(d)をすべて提案どおりに決めた（ADR-059「POに決めてほしいこと」5〜8）。

| 項 | 提案（採用） | 他の案 | 実装 |
|---|---|---|---|
| (a) 段の置き場所 | 案2: Gatewayは境界に限り、段の合成はG1-03の層で必ず行う。Gatewayはその層が作ったrouteを受ける | 案1: Gatewayが段を持つ。案3: ホストの責任（文書だけ） | G1-03（§3の文はDOC-10で改めた） |
| (b) `ETag` | 200・201の答えに省略できる`etag`。`"`を除く見えるASCII、1〜256文字。Gatewayが`ETag: "<値>"`を付ける | `ETag`をやめ、versionを本文に入れる | G1-02e |
| (c) JSONの検査 | 案1: subpath `@accesskit/gateway/json`で出す。参照ホストはHTTPの本文とpolicy文書の両方で使い、`hasDuplicateKeys`を消す | 案2: 出さない。全経路の移行まで検査が2つ残る | G1-02e（参照ホストの置換えはG1-02d） |
| (d) エラーの`code` | 案1: Gatewayを参照ホストに揃える（`unauthenticated`・`internal_error`） | 案2: 参照ホストをGatewayに揃える | G1-02e |
| (e) dot segmentの文 | 訂正（決定ではない） | — | DOC-10で§3に反映した |

## 5. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `node -e`（§3の`new Request(...).url`） | §3の表のとおり |
| `grep`（参照ホストとGatewayの`code`、§2.4） | §2.4の表のとおり |
| `git diff --check` | 問題なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | 29件OK |

コードは変えていないので、`pnpm test`と欠陥注入は実行していない。

## 6. 安全上の残余リスク

- **G1-03で層を作るまで、段は必須になっていない:**
  - G1-02dまでの間、Gatewayに登録するrouteの段は、ホストのhandlerの書き方に頼る。G1-02dの1つのrouteは、参照ホストの`readItem`（`enforceRead`）を呼ぶ。
  - G1-03で段を合成する層ができるまで、この状態が続く。G1のゲートの前に閉じる。
- **前段とのpathのずれ（§3）:** Gatewayの中では閉じているが、前段の設定は配置の要件である。パッケージからは検査できない。
- **`etag`の値:** G1-03の層ができるまでは、handlerが選ぶ。認可したversionと違う値を返す誤りは、Gatewayでは見つけられない（参照ホストの試験で確かめる）。

## 7. 次

- POは(a)〜(d)を提案どおりに決めた（2026-12-18）。決定は、ADR-059の「POに決めてほしいこと」5〜8とStatusに書いた。
- 次のdeltaはG1-02e（DOC-09 §4.4）。締切のtimer、答えの大きさの検査の順と、DOC-10の決定（(b)〜(e)）を実装する。
