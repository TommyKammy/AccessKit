# G1-02a | Honoの依存調査（ADR-019）と、Gatewayの境界の振る舞い

- 実施日: 2026-12-17 JST
- ブランチ: `g1/02a-gateway-adr`（main `e749425`の上）
- 位置付け: G1-02（Honoのrouteと上限つきのHTTP）の1つ目。ADR-059（proposed）の材料
- 受入（このdeltaの範囲）: ADR-019の導入時の記録（版・公開日・advisory・license・保守者）。受入G03・G05・G06の試験は、後のdeltaで行う
- 関係: ADR-019、ADR-058（identity）、ADR-059（起案）、05 §1、06 S12・S13・S20、12 INV-17、G0-02の記録（hono）
- 情報源:
  - npm registry（`npm view`）
  - GitHub Advisory Database（`gh api /advisories`）
  - GitHub上のHonoのソース（`gh api repos/honojs/hono/contents/...?ref=v4.13.23`）
  - 参照ホストのソース（`examples/reference-host/src/host.mjs`・`policy.mjs`）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0

**このdeltaでは、HonoもNode adapterもインストールしていない。** `package.json`とlockfileは変えていない。

## 1. 版の選択（14日ルール）

`npm view`（2026-12-17に実行）:

| パッケージ | 版 | 公開日（UTC） | 14日以上か |
|---|---|---|---|
| hono | **4.13.23** | 2026-11-26 | **済（21日）** |
| hono | 4.13.24 | 2026-12-08 | 未 |
| hono | 5.0.0 | 2026-12-08 | 未（メジャー版。2026-12-22に14日） |
| hono | 4.13.26・5.0.2 | 2026-12-12 | 未 |
| hono | 5.0.3・4.13.27 | 2026-12-14 | 未。`latest`は5.0.3 |
| @hono/node-server | **2.1.11** | 2026-11-20 | **済（27日）** |
| @hono/node-server | 2.1.12 | 2026-12-14 | 未 |
| @hono/node-server | 2.1.13・1.19.20 | 2026-12-15 | 未。`latest`は2.1.13 |

- 候補はhono **4.13.23**と@hono/node-server **2.1.11**。
- Honoは、2026-12-08にメジャー版5.0.0を出したばかりである。4.xも並行して更新している（4.13.27まで）。
  - 5.xは、14日を満たしてから、変更点（breaking changes）とあわせて見直す（ADR-059「POに決めてほしいこと」3）。

## 2. 供給網の記録

| 項目 | hono 4.13.23 | @hono/node-server 2.1.11 |
|---|---|---|
| license | MIT | MIT |
| 直接依存 | なし | なし（peer: `hono ^4 \|\| ^5.0.0-0`） |
| 保守者（npm） | 1人 | 1人（同じ保守者） |
| 展開後の大きさ | 1,320,739 B（JSX・SSG・各種middlewareを含む。`exports`は77） | 141,860 B |
| engines | — | node >= 20 |
| advisory（GitHub Advisory DB） | 61件。うち53件が2026年に公開された | 9件。うち7件が2026年に公開された |
| 4.13.23・2.1.11に効くadvisory | なし | なし |

**honoの2026年のadvisory**

修正の版は4.13.16が最新で、4.13.23は既知のすべてを含む。

機能ごとの数は、要約（summary）の語で機械的に分類し、最初に当てはまった分類で数えた。

| 分類（要約の語） | 件数 |
|---|---|
| JSX・CSS・SSR・`memo`・`cx`（XSS・注入・リクエストをまたぐ漏えい） | 10 |
| `serveStatic`・`toSSG`（path traversal・二重のdecode・繰り返しのslash） | 7 |
| cookie（`Vary: Cookie`のcache middlewareを含む） | 7 |
| adapter・conninfo・IP制限（AWS Lambda・Lambda@Edge・API Gateway・IPv6） | 6 |
| `parseBody`・`validator`・クエリの解析（深いネスト・`__proto__`・multipart） | 5 |
| JWT（middlewareのscheme・NumericDate） | 4 |
| CORS（Originの反射・ReDoS・Vary） | 3 |
| `mount()`（middlewareを迂回されるpath） | 2 |
| `bodyLimit`（chunked・長さの過少申告で迂回） | 2 |
| RegExpRouter（wildcardのmiddlewareを飛ばす） | 1 |
| cache middleware | 1 |
| csrf | 1 |
| その他（Language middleware・Proxy helper・timing・SSEなど） | 4 |
| 計 | 53 |

G0-02の記録（「middleware迂回系のadvisoryが多数」）と同じ傾向である。

**@hono/node-serverの2026年のadvisory**
- `serveStatic`（二重のdecode・繰り返しのslash・Windowsの`\`）
- requestのpathの`\`
- WebSocketの切断

## 3. Honoの振る舞い（4.13.23のソース）

| 点 | 振る舞い | ADR-059での扱い |
|---|---|---|
| pathの取り出し（`src/utils/url.ts`の`getPath`） | `%`があると`decodeURI`系でdecodeする。不正な`%`の並びは飛ばして、残りをdecodeする（寛容） | `getPath`の選択肢で、decodeしない自前の関数を渡す。そのうえで、pathが正規の形でなければ404にする（ADR-059 §3） |
| `HEAD` | `#dispatch`は`HEAD`を`GET`として処理する。`GET`のhandlerを実行し、本文だけを捨てた応答を返す | Honoへ渡す前に、登録していないmethodとして405にする。`GET`のhandlerを`HEAD`で動かさない |
| methodが合わない | routerに合うものがなければ`notFoundHandler`（404）。405は返さない | 登録したpathの他のmethodは、自前で405（`Allow`つき）にする |
| 既定のエラー処理（`errorHandler`） | `console.error(err)`の後、`Internal Server Error`（text）で500を返す | `onError`で置き換える。閉じたJSONの500を返し、例外の内容を出さない（INV-14） |
| 本文の読み取り（`c.req.json()`・`text()`・`arrayBuffer()`・`parseBody()`） | 全体を読む。上限がない（`bodyLimit` middlewareは別。chunkedでの迂回のadvisoryが2件） | 使わない。`c.req.raw.body`のstreamを、自前の上限つきの読み取りで読む |
| `strict` | 既定でtrue（末尾の`/`を区別する） | trueのまま |
| router | 既定はSmartRouter（RegExpRouterとTrieRouter）。他も`exports`にある | wildcardのrouteとmiddlewareを使わないので、既定のままにする |

## 4. JSONの重複キー（05 §1「重複キーは境界で拒否する方針」）

参照ホストには、すでに重複キーの検査がある。
- `examples/reference-host/src/policy.mjs`の`hasDuplicateKeys(text)`。
- `JSON.parse`に通った文字列を、1回走査する。objectごとにキーの集合を持ち、同じキーが2回あれば真を返す。
- 使っている所: PATCHとPAPの本文（`host.mjs`の`readJsonObject`）と、保存したpolicy。

npmにも候補はある。ただし、上限（深さ・node数）と重複キーの拒否を、1回の走査で行うものは見つけていない（今回は調べていない）。ADR-059 §5は、参照ホストの検査をパッケージに上げることを提案する（「POに決めてほしいこと」4）。

## 5. 見直しの条件

- **単独の保守者:** honoと@hono/node-serverは、同じ1人の保守者である（joseも1人。ADR-058）。
  - Honoの型は、Gatewayのパッケージの外に出さない。公開するのはWeb標準の`fetch(Request): Promise<Response>`だけにする（ADR-059 §1）。
  - これで、Honoを使わない実装に差し替えられる。
- **advisoryの多さ:** 2026年に53件ある。
  - 使う機能を、ADR-059 §2の一覧に限る。
  - 新しい版を入れるときに、advisoryと変更点を見る。
- **5.x:** 14日を満たしてから見直す（ADR-059「POに決めてほしいこと」3）。

## 6. 実行したコマンド

| コマンド | 結果 |
|---|---|
| `npm view hono --json`、`npm view @hono/node-server --json` | 版と公開日、license MIT、保守者1人、依存なし（§1・§2） |
| `npm view hono@4.13.23 dist.unpackedSize dependencies --json` | 1,320,739 B、依存なし |
| `npm view @hono/node-server@2.1.11 dist.unpackedSize dependencies peerDependencies engines --json` | 141,860 B、peerは`hono ^4 \|\| ^5.0.0-0`、node >= 20 |
| `gh api "/advisories?ecosystem=npm&affects=hono&per_page=100"` | 61件（2026年53件）。4.13.23に効くものなし（§2） |
| `gh api "/advisories?ecosystem=npm&affects=@hono/node-server&per_page=100"` | 9件（2026年7件）。2.1.11に効くものなし |
| `gh api "repos/honojs/hono/contents/{src/utils/url.ts,src/hono-base.ts,src/request.ts,package.json}?ref=v4.13.23"` | §3 |
