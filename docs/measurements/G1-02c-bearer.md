# G1-02c | Bearerの認証と同時数（ADR-059 §7・§4）

- 実施日: 2026-12-17 JST
- ブランチ: `g1/02c-bearer`（main `e1a3e95`の上）
- 位置付け: G1-02の3つ目。ADR-059（accepted、DOC-08）の§7（Bearerの認証）と§4の同時数を、`@accesskit/gateway`に足した
- 関係: ADR-059、ADR-058、05 §1、06 S12、12 INV-01・INV-14
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、hono 4.13.23、@hono/node-server 2.1.11（試験だけ）、fast-check 4.10.3

## 1. 変更範囲

| ファイル | 内容 |
|---|---|
| `packages/gateway/src/bearer.ts`（新規） | `createBearerAuthenticator`と`bearerToken`（§2） |
| `packages/gateway/src/index.ts` | `limits.maxConcurrent`と枠の管理（§3）。bearerの公開 |
| `packages/gateway/package.json`、`tsconfig.json` | `@accesskit/identity-jose`を型だけのpeer（とdevDependency）にした。identity-joseへの参照 |
| `packages/gateway/test/bearer.test.mjs`（新規） | 6件（§4） |
| `packages/gateway/test/concurrency.test.mjs`（新規） | 6件（§4） |
| `packages/gateway/test/http.mjs`（新規） | loopbackのサーバー・生のsocket・エラーの本文の検査。`gateway.test.mjs`から移した |
| `packages/gateway/test/gateway.test.mjs` | 共有の補助を`http.mjs`から読む。既定の上限と設定の試験に`maxConcurrent`を足した |
| `scripts/faults/G1-02c.mjs`（新規）、`scripts/faults/G1-02b.mjs` | 欠陥注入22件（§5）。G1-02bの1件は、`within`の引数が変わったので、置き換える文字列を直した |
| `scripts/check-boundaries.mjs`、`scripts/package-check.mjs` | gatewayに`@accesskit/identity-jose`（型だけ）を許す |
| `test/consumer/app.mjs`、`test/consumer/gateway.ts` | 配布の検査（§6） |
| `test/scripts/fault-injection.test.mjs` | `G1-02c`を登録 |
| `pnpm-lock.yaml` | workspaceのリンク1つ（§7） |
| `docs/adr/ADR-059-hono-gateway.md`、`docs/adr/README.md` | 具体化したことと証跡 |

## 2. Bearerの認証（`createBearerAuthenticator({ verify, now, resolve })`）

返すのは、`createGateway`の`authenticate`に渡す関数である。`authenticate`は今も必須なので、認証のないrouteは作れない。

1. **ヘッダーの形**（`bearerToken(headers)`）
   - `Authorization`の値が、`Bearer`（大文字・小文字は問わない）、空白1つ、JWSのcompact（空でないbase64urlの段が`.`で3つ）のときだけ、tokenを取り出す。
   - なし、他のscheme、空白2つやtab、段の数の違い、`=`・`+`・`/`、後ろのパラメーターや`, `は、どれも401。
   - 2つのヘッダーは、`Headers`が`, `でつなぐので、拒否される。
   - この段では、時計も検証も呼ばない。
2. **検証:** `verify(token, now())`を呼ぶ。`verify`はADR-058の検証（`createJwksVerifier(...).verify`）、`now`はホストの時計である。
   - `rejected`は401、`unavailable`は503。
   - `verified`で、`profileId`・`issuer`・`subject`がすべて文字列のときだけ、次へ進む。
   - それ以外の形・知らない`status`・不正な時刻は`TypeError`にする。Gatewayは500と`authenticate_error`にする。許可にはしない。
3. **主体の解決:** `resolve(identity, signal)`を呼ぶ。
   - `identity`は、凍結した`{ profileId, issuer, subject }`だけである。tokenとclaimは渡さない。
   - disabled・所属・epochの確認は、ホストが行う（ADR-058 §3）。
   - 結果はGatewayの`AuthResult`で、`rejected`は401、`unavailable`は503。形が違えば500。
   - 締切を過ぎていれば、`resolve`を呼ばずに503にする。

## 3. 同時数（`limits.maxConcurrent`）

- 既定は64、範囲は1〜65,536（範囲の外は`TypeError`）。
- 数えるのは、routingを通った要求（routeとmethodが合ったもの）だけである。404・405は数えない。
- 上限に達していれば、すぐに503を返す。`authenticate`もhandlerも呼ばない。
- 要求は、答えを作り終え、かつ自分が呼んだホストの関数（`authenticate`・handler）がすべて終わるまで、枠を持つ。
  - signalを無視するhandlerは、締切の503の後も枠を使い続ける。上流を守るためで、handlerがsignalに従えば、すぐに枠は返る。
  - clientが去った要求も、`authenticate`が終わるまで枠を持つ。
  - 枠を数えるのは同期的である。答えを作る時点で、呼んだホストの関数がすべて終わっていれば、`fetch`の答えが呼び手に届く前に枠を返す。終わっていない関数があれば、最後の1つが終わったときに返す。
    - 最初は、`Promise.all`の後で枠を返していた。PR #75のレビュー（Codex）が、上限1で`await`して続けて呼ぶと、2つ目が503になりうると指摘した。呼び手の続きのほうが、枠を返すより先に動くためである。§5の#16で、この遅れを欠陥として加えた。
- 既定の64は、仮の値である。参照ホストに組み込むとき（G1-02d）に、上流の数と合わせて見直す。

## 4. 試験

**`bearer.test.mjs`（6件）**
- 本物の`createJwksVerifier`（`@accesskit/identity-jose/jwks`）を使う。鍵とtokenは、Web Cryptoで作ったES256の合成のものである。JWKSは注入したfetchが返し、時刻は試験のものを使う。

| 試験 | 確かめること |
|---|---|
| ヘッダーの形 | 受ける4例と、拒否する23例。2つのヘッダー。性質試験（500回）: ランダムなscheme・空白・段で、独立に書いた規則と一致する |
| 正しいtoken | loopback HTTPで200。`resolve`が受けるのは凍結した3つの項目とsignalだけ。JWKSは1回だけ取得する |
| 形の違うヘッダー | 6例が401（`WWW-Authenticate: Bearer`）。生のsocketで2つの`Authorization`を送ると401（adapterは両方を渡す）。どれも時計も検証も呼ばない |
| 検証の拒否 | 期限切れ・知らないissuer・違うaudience・別の鍵の署名・`typ: JWT`・HS256の6例が401。JWKSが取れなければ503。どれも`resolve`を呼ばない |
| ホストの`resolve` | `rejected`は401、`unavailable`は503、例外と形の違う結果（principalなし、余分なキー）は500と`authenticate_error`。例外の内容は出ない |
| 契約違反 | 検証の結果の欠け・知らない`status`（項目がそろっていても）・`null`・例外、不正な時刻（NaN、数値）の7例は500。誤った設定6例は`TypeError` |

**`concurrency.test.mjs`（6件）**
- `fetch(Request)`へ直接、または loopback HTTPで送る。ホストの関数は、試験が開ける門で止める。

| 試験 | 確かめること |
|---|---|
| 上限を超えた要求 | 上限2で2つを止めると、3つ目は503で、`authenticate`もhandlerも動かない。404・405はそのまま答える。門を開けると、2つずつ通る |
| 続けて呼ぶ要求 | 上限1で、`await`して1つずつ送る10個（200・422・handlerの例外・不正な答え・401・400・415・未宣言のquery）は、どれも503にならない。待ちは入れない |
| signalを無視するhandler | 上限1、締切100 msで、handlerが止まったままなら503。その後も枠は埋まっている（次は503）。handlerが終われば200 |
| 遅い認証とclientの離脱 | 上限1で、`authenticate`が止まっている間にclientが去ると503。`authenticate`が終わるまで次は503。終われば200 |
| 性質試験（100回） | 上限1〜6と、ランダムな要求の列（遅い・速い・route外）で、同時に止まるhandlerは上限以下。通るのはちょうど`min(上限, routeのある要求)`。404の数が合う。断られた要求は何も動かさない。終わった後、上限の数だけ通り、次の1つは503 |
| HTTP | 413で断った本文の要求は枠を返す。止まったhandlerの間は、別のrouteの要求も503 |

**試験を書いた後に見つけたこと（2件）**
- **「verified以外の結果を通す」を見逃した:** 知らない`status`の例が、項目の検査でも止まる形（`{ status: 'ok' }`）だけだった。項目がそろった`{ status: 'pending', ... }`を足した。
- **「handlerを枠で待たない」を見逃した:** 試験は、503を受けたのと同じtickで次の要求を送っていた。当時は枠を数microtask遅れて返していたので、欠陥があっても、まだ返っていなかった。枠を持ち続けることを確かめる前に、10 ms待つようにした（遅い認証の試験も同じ）。
- **PR #75のレビュー:** 枠を返すのが遅れること自体が誤りだった（§3）。枠を同期的に返すようにし、枠が戻ったことを確かめる前の`sleep(0)`（7か所）を外した。待ちを入れずに続けて呼ぶ試験を足した。
  - 1 microtaskだけ遅らせる形は、検出されない。`fetch`のfinallyで積んだmicrotaskは、呼び手の`await`の続きより先に動くので、呼び手から見て違いがない。欠陥には、元のコードと同じ深さの遅れ（`Promise.all`の後）を使った。

## 5. 欠陥注入（`node scripts/fault-injection.mjs G1-02c --allow-dirty --json <file>`）

段は、build（`tsc -b packages/gateway`）→ `bearer.test` → `concurrency.test` → `gateway.test`。baselineはpassした。

22件すべてを検出した（等価なし）。#16は、PR #75のレビューの指摘を直した後に加えた。

| # | 欠陥 | 検出した段（失敗した試験の数） |
|---|---|---|
| 1 | schemeの大文字・小文字を区別する | bearer.test（2） |
| 2 | schemeの後の空白を1つ以上認める | bearer.test（2） |
| 3 | tokenの文字を問わない | bearer.test（2） |
| 4 | tokenの後を見ない（2つ目のヘッダー・パラメーターを通す） | bearer.test（2） |
| 5 | tokenの段の数を問わない | bearer.test（2） |
| 6 | rejectedを503にする | bearer.test（1） |
| 7 | unavailableを401にする | bearer.test（1） |
| 8 | verified以外の結果を通す | bearer.test（1） |
| 9 | verifiedの項目を検査しない | bearer.test（1） |
| 10 | resolveに検証の結果をそのまま渡す | bearer.test（1） |
| 11 | resolveに渡すidentityをfreezeしない | bearer.test（1） |
| 12 | 時刻の値を検査しない | bearer.test（1） |
| 13 | 形の違うヘッダーでも時刻を読む | bearer.test（1） |
| 14 | 同時数を検査しない | concurrency.test（5） |
| 15 | 同時数の上限を1つ緩める | concurrency.test（5） |
| 16 | 答えを返したら枠を返す（hostの関数を待たない） | concurrency.test（2） |
| 17 | 枠を答えの後で遅れて返す（Promise.allの後） | concurrency.test（3） |
| 18 | 認証の関数を枠で待たない | concurrency.test（1） |
| 19 | handlerを枠で待たない | concurrency.test（1） |
| 20 | 枠を返さない | concurrency.test（6） |
| 21 | routeのない要求にも枠を使う（404の前に503） | concurrency.test（2） |
| 22 | 同時数の範囲に0を認める | gateway.test（1） |

`within`の引数が変わったので、G1-02bの欠陥「締切の後もhandlerを待つ」の置き換える文字列を直した（PR #75の修正の後も、もう一度直した）。G1-02bの35件は、この変更の上でもすべて検出した。

## 6. 配布（`pnpm run package:check`）

| 検査 | 結果 |
|---|---|
| tarball | `@accesskit/gateway`: 12ファイル、13,508 B（`bearer.js`・`bearer.d.ts`が増えた）。entryは`index`だけ |
| 依存の宣言 | `dependencies`は`hono` 4.13.23だけ。`peerDependencies`は`@accesskit/identity-jose`（型だけ。実行時のpeerではない）。`@hono/node-server`はdevDependencyだけ |
| 消費者の実行（`app.mjs`） | 公開の名前8個（`bearerToken`・`createBearerAuthenticator`を足した）。`dist/bearer.js`へのdeep importを拒否する。`createBearerAuthenticator`と消費者の`createJwksVerifier`で、正しいtokenは200、`Basic`と段の違うtokenは401。JWKSは追加で取得しない |
| 消費者の型検査（lib `dom`） | ok。`JwksVerifier`の`verify`をそのまま`verify`に渡せる。`resolve`の`identity`にclaimはない（型エラー） |
| 束（neutral platform） | `createGateway`の束は31,608 B、gzip 12,403 B。module 27で、取り込むのは`@accesskit/gateway`と`hono`だけ（MIT） |

## 7. 依存の差分（ADR-019）

- 外部の依存は増えない。lockfileに足したのは、`packages/gateway`のdevDependencyとしての`@accesskit/identity-jose`（`link:../identity-jose`）だけである。
- `@accesskit/identity-jose`は、`peerDependencies`（`workspace:*`）にした。使うのは検証の結果の型（`VerifyResult`）だけで、出力したJSにimportはない（`bearer.js`）。宣言（`bearer.d.ts`）が型をimportする。`@accesskit/dlp-detectors`の`@accesskit/dlp`と同じ形である。

## 8. ADR-059から具体化したこと

ADR-059の決定（PO決定1〜4）は変えていない。

- **Bearerは部品にする（§7）:** `createBearerAuthenticator({ verify, now, resolve })`が`authenticate`を作る。`resolve`は、凍結した`{ profileId, issuer, subject }`とsignalだけを受ける。
- **`Authorization`の形:** `Bearer`、空白1つ、JWSのcompactだけを受ける。
  - Nodeの`req.headers`は、重複の`Authorization`を捨てる。@hono/node-server 2.1.11は`rawHeaders`からヘッダーを作るので、2つとも`Headers`に入り、`, `でつながる（試験で401を確かめた）。
  - 別のadapterでは、重複の扱いを確かめる必要がある（§10）。
- **`@accesskit/identity-jose`は型だけのpeer（§1の改め）:** §1は依存とした。実行時のimportがないので、peerにした。
- **同時数（§4）:** `limits.maxConcurrent`（既定64）。routingを通った要求だけを数え、ホストの関数が終わるまで枠を持つ。

## 9. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `node --test packages/gateway/test/*.test.mjs` | 30/30 pass（json 4、gateway 14、bearer 6、concurrency 6）。3回続けてpass |
| `node scripts/fault-injection.mjs G1-02c --allow-dirty --json <file>` | 22/22検出、baseline pass |
| `node scripts/fault-injection.mjs G1-02c G1-02b --allow-dirty --json <file>` | G1-02bは35/35検出（この変更の上で） |
| `node --test test/scripts/check-boundaries.test.mjs test/scripts/fault-injection.test.mjs` | 16/16 pass |
| `pnpm test` | 627/627 pass（615件と、新しい12件）。boundaries ok（12パッケージ） |
| `pnpm run package:check` | exit 0（§6） |
| `pnpm audit` | No known vulnerabilities found |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | 29件OK |

## 10. 安全上の残余リスク

- **signalを無視するhandler:** 枠を持ち続けるので、そういうhandlerが続けば、全体が503になる。上流を守る側に倒した。handlerはsignalに従う必要がある（G1-03の上流の呼出しでは、締切をsignalから作る）。
- **既定の64:** 仮の値である。上流の数と、待たせずに断る（503）ことの影響は、G1-02dの参照ホストで見る。`Retry-After`は付けない（ヘッダーは閉じた集合）。
- **重複の`Authorization`:** 拒否は、adapterが重複を`Headers`に入れることに依存する。@hono/node-server 2.1.11では確かめた。ホストが別のadapterを使うときは、そのadapterで確かめる必要がある。
- **401の理由:** 401は、ヘッダーの形・検証の拒否・`resolve`の拒否を区別しない（`WWW-Authenticate: Bearer`だけ）。拒否の理由をホストの指標に出す口は、まだない。

## 11. 次

G1-02d: 参照ホストの1つのroute（チケットのGET）を、Gateway経由に置き換える。Bearer（JWT）で受け、直接の経路が残らないことを試験する（G05）。
