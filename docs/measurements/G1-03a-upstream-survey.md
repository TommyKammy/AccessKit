# G1-03a | upstreamの呼出しの調査（Node 26のfetch）と、段を合成する層の材料

- 実施日: 2026-12-18 JST
- ブランチ: `g1/03a-facade-adr`（main `ebb5b9d`の上）
- 位置付け: G1-03（Gatewayの非同期の境界: 最終の認可・締切・mock。G04・G05）の1つ目。ADR-060（proposed）の材料
- 受入（このdeltaの範囲）: 調査と起案だけ。受入G04と、G05の「許可した送り先だけ」の試験は、後のdeltaで行う
- 関係: ADR-059（DOC-10 (a)・(b)）、ADR-058（JWKSの取得）、ADR-018（MetricsPort）、05 §1、06 S05・S13・S15・S23、12 INV-11・INV-17、DOC-09 §5（M-2(3)、G1-03を分ける案）、DOC-12（v0.1はG1のGateまで）
- 情報源:
  - Node v26.13.0のfetch（同梱のundici 8.12.2）を、loopbackの`node:http`のserverに向けて実行した結果（§3。probeは§7）
  - このリポジトリのソース（`packages/gateway`・`packages/enforcement`・`packages/core`・`packages/identity-jose/src/jwks.ts`・`examples/reference-host/src/host.mjs`）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0

**このdeltaでは、コード・契約・依存を変えていない。** probeはscratchの場所で実行し、コミットしていない（本文は§7に載せた）。

## 1. G1-03に残っていること

パックのG1-03は「Gateway非同期境界: 最終認可・deadline・mock（G04・G05）」である。G1-02までに済んだことと、残っていることは次のとおり。

| 項目 | 状態 |
|---|---|
| G04 非同期の失効・締切（古い応答を返さない、abortを無視する相手の結果も捨てる） | 未。Gatewayの締切（G1-02b・e）と`enforceRead`のsignal（E1-02）はある。upstreamはまだない |
| G05 未登録のrouteと直接の経路を通さない | G1-02b（未登録のroute・method）、G1-02d（参照ホストのチケットのGET） |
| G05 許可した送り先だけ | 未。upstreamの呼出しがまだない |
| DOC-10 (a) 段を合成する層。Gatewayはその層が作ったrouteだけを受ける | 未。参照ホストのhandlerが`enforceRead`を呼んでいる |
| DOC-10 (b) `etag`を`enforceRead`の証跡のversionから作り、handlerに選ばせない | 未（参照ホストのhandlerが`evidence.decision.resourceVersion`を渡している） |
| DOC-09 M-2(3) 401・503・413などをホストの指標に出す口 | 未 |

## 2. 今のコードの事実

- **Gatewayのroute（ADR-059）:** `{ method, path, body?, query?, handle(input) }`だけである。`handle`は任意の関数で、答えは`{ status, body }`か`{ status, bytes, etag? }`。認可の段は、型でも登録でも要らない。
- **段の合成:** 参照ホストのGatewayのhandlerが、旧入口と同じ`answerRead`を呼ぶ（G1-02d）。`answerRead`の中で`enforceRead`（読込み・認可・投影・出力のDLP・封印・最終の検査）を呼ぶ。
- **`enforceRead`の`load`:** ホストの関数で、`LoadedResource`か`undefined`を返す。投げれば`HOST_ERROR`（stage `load`）。signalは各awaitと競争し、abortの後に返った結果は捨てる（E1-02）。最終の検査が`'stale'`なら、1回だけ`load`から読み直す。
- **証跡のversion:** 配送した結果の`evidence.decision.resourceVersion`が、認可したversionである。
- **upstreamの前の拒否に使える関数:** coreの`planAccess`は、行に依らない検査（主体・型・action・epoch・tenant・active）と候補のgrantを見て、候補がなければ`deny NO_GRANT`を返す（純粋、投げない）。`describeAction`は型とactionのfieldを返すだけで、主体を見ない。
- **HTTPで外へ出る既存の部品:**
  - `@accesskit/identity-jose/jwks`（G1-01c）: fetchはホストが渡す。`redirect: 'manual'`（3xxは`bad_status`）、締切（`AbortSignal.timeout`）、`Accept`だけ、宣言のContent-Lengthが上限を超えれば読まない、streamで読み上限で`cancel`、fatalなUTF-8、`JSON.parse`。結果は閉じた形。
  - `@accesskit/audit`（I1-07）: fetchはホストが渡す（パッケージはネットワークをimportしない）。
- **境界の検査（`scripts/check-boundaries.mjs`）:** パッケージごとに依存・import・timerを制限する。gatewayは`hono`（rootだけ）と`@accesskit/identity-jose`だけ、timerは`index.ts`の`setTimeout`（`clearTimeout`と組）だけ。

## 3. Node 26のfetchの振る舞い（実測）

loopbackの`node:http`のserver（`127.0.0.1`、空いているport）に向けて、Node v26.13.0のglobalの`fetch`を呼んだ。

| 試したこと | 結果 | upstreamの呼出しへの意味 |
|---|---|---|
| 302に`redirect: 'error'` | `TypeError: fetch failed`（cause `unexpected redirect`） | redirectに従わせない方法の1つ |
| 302に`redirect: 'manual'` | status 302、`location`が読める、`type: 'basic'` | 3xxを「許可しないstatus」として閉じた結果にできる（JWKSと同じ） |
| `Content-Encoding: gzip`の答え（142 B） | fetchが自動で展開し、読んだのは100,008 B。`content-encoding: gzip`のヘッダーは残る | 展開した後のbytesを数えて上限を守る。初期はidentityだけ（05 §1）にするなら、読む前にヘッダーで拒否できる |
| 同じ答えに、requestで`Accept-Encoding: identity` | serverが無視してgzipを返すと、fetchはやはり展開した | 送るヘッダーだけでは防げない。答えのヘッダーで拒否する |
| fetchの既定の`Accept-Encoding` | `gzip, deflate` | 送るヘッダーは、AccessKitが固定する |
| requestに`Host: evil.example` | 無視された。serverが受けたのは`127.0.0.1:<port>` | Hostヘッダーは呼出し側が変えられない |
| 本文の途中でsignalをabort（理由は`TimeoutError`） | 読み終えた5 Bの後、次の`read()`が`TimeoutError`で拒否 | 締切で読取りを止められ、理由も区別できる |
| 宣言のContent-Length 5に7 Bを送る | 例外なく、最初の5 B（`{"a":`）だけを返した | 長さの誤りは見えない。strictなJSONの解釈で多くは落ちるが、切った結果が正しいJSONになる場合は通る（相手の誤り。§6） |
| 既定の`User-Agent` | `node` | 送るヘッダーは、AccessKitが固定する |
| 環境変数`HTTP_PROXY`だけ | proxyを使わない（直接つながった） | proxyは運用者が`NODE_USE_ENV_PROXY`で選ぶものだけ |
| `NODE_USE_ENV_PROXY=1`と`HTTP_PROXY` | proxyに向かった（`ECONNREFUSED`） | 利用者（APIの呼出し側）には委ねていない。運用者の設定として記録する |

## 4. 05 §1の要求との照合

| 要求（05 §1） | upstreamの呼出しでの扱い（ADR-060の提案） |
|---|---|
| 許可されたupstream endpointを管理者が登録する。任意のURLを中継しない | 送り先は、登録したendpoint（固定のorigin・method・pathの型）の名前で選ぶ。呼出し側が渡せるのは、pathの引数（unreservedの文字だけ）だけ |
| 外部のURL、redirect、proxyの設定、Hostヘッダーを利用者に委ねない | URLはendpointから作る。`redirect: 'manual'`で3xxは許可しないstatus。Hostはfetchが変えさせない（§3）。proxyは運用者の環境変数だけ |
| content encodingは初期identityだけ。upstreamのクライアントの自動展開もbytesの上限に含める | `Content-Encoding`がidentity以外なら、本文を読まずに拒否する。上限は、fetchが展開した後のbytesで数える |
| 実chunkのbytes・chunkの処理数・締切・同時数で制限する | 宣言のContent-Lengthと、読んだbytes・chunkの数で制限する。締切は要求のsignalと、endpointの締切の早いほう |
| TextDecoderはfatal、上限を超えたらreaderをcancel、timeout・abort・errorの後に解放する | JWKSと同じ読み方（`@accesskit/gateway/json`の`parseStrictJson`で解釈） |
| DNS・ネットワークの出口はallow-list。loopback・metadata・private宛の誤接続の防止は配置の要件 | endpointのoriginは登録で固定する。名前解決の結果の検査はしない（配置の要件のまま。ADR-060の残余） |
| トークンやupstreamのcredentialはSecret Managerなどに置き、ブラウザへ返さない | credentialは、ホストの関数がendpointごとに渡す。入口の要求のヘッダーは転送しない |

## 5. 依存

- **新しい依存は要らない。** fetchはホストが渡す（`globalThis.fetch`でよい）。JWKS（G1-01c）・audit（I1-07）と同じ形で、パッケージはネットワークをimportしない。
- Node v26.13.0のfetchは、同梱のundici 8.12.2である（`process.versions.undici`）。版は、Nodeの版と一緒に変わる。
- `node:http`の`request`を直接使う案も比べた（ADR-060のAlternatives）。展開を自分で選べるが、Node専用の型と実装が要り、境界の検査（DOMとNodeの型を出さない）に合わない。

## 6. 気づいたこと（このdeltaでは直さない）

- **JWKSの取得は`Content-Encoding`を見ない:** fetchが展開した後のbytesを64 KiBで数えるので、bytesの上限は守られる。ただし、05 §1の「初期はidentityだけ」とは揃っていない。upstreamの呼出しで拒否の部品を作るときに、JWKSにも同じ検査を足すかを決める（ADR-060の「POに決めてほしいこと」に入れていない。小さな改めとして、G1-03bで扱う候補）。
- **Content-Lengthより長い本文:** fetchは黙って切る（§3）。切った結果が正しいJSONになる相手の誤りは、AccessKitでは見つけられない。upstreamは登録した相手だけなので、残余として記録する。

## 7. 実行したコマンド

```bash
node fetch-probe.mjs
HTTP_PROXY=http://127.0.0.1:9 http_proxy=http://127.0.0.1:9 node proxy-probe.mjs
NODE_USE_ENV_PROXY=1 HTTP_PROXY=http://127.0.0.1:9 http_proxy=http://127.0.0.1:9 NO_PROXY= no_proxy= node proxy-probe.mjs
node -e "console.log(process.versions.undici)"
```

`fetch-probe.mjs`（要点。serverは`127.0.0.1`の空いているportで、`/redirect`は302、`/gzip`はgzipした約100 KBのJSON、`/slow`は本文を2回に分けて送り、`/lie`はContent-Length 5で7 Bを送る）:

```js
await fetch(base + '/redirect', { redirect: 'error' });          // TypeError (cause: unexpected redirect)
await fetch(base + '/redirect', { redirect: 'manual' });         // 302, location readable
await fetch(base + '/gzip');                                     // decoded: 100,008 B; content-encoding: gzip kept
await fetch(base + '/gzip', { headers: { 'accept-encoding': 'identity' } }); // still decoded
await fetch(base + '/ok', { headers: { host: 'evil.example' } });            // server sees 127.0.0.1:<port>
// /slow: read the first chunk, abort the signal with a TimeoutError, the next read() rejects with it
await (await fetch(base + '/lie')).text();                       // '{"a":' (no error)
```

`proxy-probe.mjs`は、loopbackのserverに1回fetchし、つながったか（`direct ok`）、proxyの`127.0.0.1:9`に向かって拒否されたか（`ECONNREFUSED`）を表示する。
