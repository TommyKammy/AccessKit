# G1-03c | `@accesskit/facade`と、Gatewayの印・観測の口・参照ホストのupstreamの型

- 実施日: 2026-12-19 JST
- ブランチ: `g1/03c-facade`（main `2913b22`の上）
- 位置付け: G1-03（Gatewayの非同期の境界: 最終の認可・締切・mock。G04・G05）の3つ目。ADR-060 §1〜§3・§5〜§7（DOC-13でaccepted）の実装
- 受入（このdeltaの範囲）: G04（upstreamを呼んでいる間の変化を最終の検査が`'stale'`として見つけ、1回だけ読み直す。abortで呼出しを止め、後の答えを使わない）、DOC-10 (a)（Gatewayの`.`は認可の部品に依存しないまま、段はfacadeが組む）・(b)（200の`etag`は証跡のversion）、DOC-09 M-2(3)（Gatewayの指標の口）
- 関係: ADR-060と「G1-03cで実装したこと」、ADR-059（Gateway）、ADR-018（`MetricsPort`）、G1-02d（参照ホストのチケットのGET）、G1-03b（`@accesskit/gateway/upstream`）、05 §1、06 S05・S13・S24、12 INV-09〜INV-11・INV-14
- 環境: Node v26.13.0 / darwin-arm64（同梱のundici 8.12.2）、pnpm 12.23.0、TypeScript 6.0.3、hono 4.13.23

## 1. 問題

G1-02dで、参照ホストのチケットのGETはGatewayを通るようになった。ただし、段（`enforceRead`）を組み、答えのstatusと`etag`を決めていたのは参照ホストのhandlerで、Gatewayは段を忘れたrouteも受けた。G1-03bのupstreamの部品は、まだどの読取りにもつながっていない。ADR-060（DOC-13で提案どおり決定）は、段を組む層を新しい製品パッケージ`@accesskit/facade`とし、Gatewayは層の印のあるrouteだけを受け、upstreamを読込みにする型を参照ホストに1つ足すと決めた。

## 2. 変更範囲

| ファイル | 中身 |
|---|---|
| `packages/gateway/src/mark.ts`（新規） | `markRoute`・`isMarked`（§3.1） |
| `packages/gateway/src/index.ts` | 印のないrouteの拒否、`metrics`の口と`gateway_answer`、`UNMATCHED_ROUTE`・`GatewayAnswerLabels`・`GatewayMetricsPort`（§3.1・§3.2） |
| `packages/gateway/package.json` | `exports`に`./route`、description |
| `packages/gateway/test/mark.test.mjs`（新規）、`test/http.mjs`、既存の試験4ファイル | 印と指標の試験6件。既存の試験は、印を付けて`createGateway`に渡す`test/http.mjs`の`createGateway`を使う |
| `packages/facade/`（新規） | `readRoute`・`upstreamLoad`・`fixedRoute`と型（§3.3〜§3.5）、試験20件 |
| `examples/reference-host/src/host.mjs` | チケットのGETを`readRoute`に置き換え、`upstreamResources`（§3.6）、Gatewayの`metrics` |
| `examples/reference-host/src/upstream.mjs`（新規） | upstreamの型の検査と、upstreamの値からチケットを作る`upstreamTicketOf` |
| `examples/reference-host/src/metrics.mjs` | ホストの指標の名前に`gateway_answer` |
| `examples/reference-host/test/upstream.test.mjs`（新規） | 試験8件（§4.3） |
| `examples/reference-host/package.json`、`tsconfig.json`、`pnpm-lock.yaml` | `@accesskit/facade`への依存とproject reference（workspaceのlinkだけ） |
| `scripts/check-boundaries.mjs`、`test/scripts/check-boundaries.test.mjs` | facadeの規則と、印のimport元の規則（§3.7） |
| `scripts/package-check.mjs`、`test/consumer/app.mjs`、`test/consumer/gateway.ts` | facadeのtarballと束、gatewayの`./route`、消費者の検査（§6） |
| `scripts/faults/G1-03c.mjs`（新規）、`scripts/faults/G1-02d.mjs`、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（§5）。G1-02dの5件は置換の元の文を新しいコードに合わせた（§5.2） |
| `docs/adr/ADR-060-composed-routes-and-upstream.md`、`docs/adr/README.md` | 「G1-03cで実装したこと」、Verification evidence、060の行の証跡 |

## 3. 実装

### 3.1 Gatewayの印（ADR-060 §2）

- `@accesskit/gateway/route`は`markRoute`だけを出す（`isMarked`はGatewayの内側で使う）。`dist/mark.js`はimportを持たない（Honoも`.`も読み込まない）。
- `markRoute(route)`は、routeがplainなobject（prototypeが`Object.prototype`）で、項目が`method`・`path`・`body`・`query`・`handle`だけで、`handle`が関数であることだけを確かめ（他は`createGateway`が検査する）、自分の項目の凍結した複製を返し、その複製をmodule内のWeakSetに入れる。元のrouteを後で変えても、印のあるrouteは変わらない。
- `createGateway`は、印のないrouteが1つでもあれば`TypeError`で作らない。印のあるrouteの展開（`{ ...route }`）も印がない。
- 既存のGatewayの試験は、`test/http.mjs`の`createGateway`（`options.routes`を`markRoute`に通して本物に渡す）を使う。Gatewayの試験は、印のimportを許された場所である。

### 3.2 観測の口（ADR-060 §6）

- `createGateway`の省略できる`metrics`は`{ increment(name, labels) }`（ADR-018の`MetricsPort`と同じ形で、Gatewayは`@accesskit/enforcement`の型をimportしない）。形が違えば`TypeError`。
- 答えを作った後に、`increment('gateway_answer', { route, status })`を1回呼ぶ。`route`は登録したpathの型（例: `GET /v1/tickets/:id`）、`status`は数字の文字列。labelsは凍結する。
- routeが決まる前の答え（414・URLの400・正規でないpathとどのrouteにも合わないpathの404）は、`route`が`unmatched`（`UNMATCHED_ROUTE`）。routeは405の検査の後に決まるので、405は`unmatched`、同時実行の上限の503はそのroute。
- portが投げても、rejectしても、答えは変わらない。

### 3.3 `readRoute`（ADR-060 §3）

- `readRoute({ path, prepare, metrics? })`は、単一のGETのrouteを作って印を付ける。pathの引数はちょうど1つ（`:[a-z][A-Za-z0-9]{0,31}`）で、それがresourceのIDである。知らない項目は`TypeError`。
- 1つの要求の手順:
  1. IDが256文字を超えれば、ホストを呼ばずに404（contracts/11 §1.1）。
  2. `prepare({ principal, id, signal, correlationId })`（凍結）はホストの関数で、その要求の`compiled`・`protection`・出力のDLP・主体のsnapshotとepoch・`load`・`finalCheck`（必須）と、省略できる`refreshPrincipal`・`confirm`・`settled`を返す。`undefined`は404（policyや読取りのprofileがない）。投げる、または必須の関数がないsetupは500。
  3. `enforceRead`が段を組む（要求のsignal、つまりGatewayの締切と相手の切断で止まる）。
  4. 答えは閉じた表で決める。ホストはstatusも`etag`も選べない（§3.4）。
  5. `settled(outcome)`があれば、答えのstatus・証跡・upstreamの使い方（本文・値・IDなし）を渡す。投げても答えは変わらない。
- `metrics`は`enforceRead`の`MetricsPort`にそのまま渡す。

### 3.4 答えの表

| 段の結果 | 答え |
|---|---|
| `deliver` | 200、封印したbytes、`etag`は`evidence.decision.resourceVersion`（DOC-10 (b)。ない場合は500） |
| `load`の`HOST_ERROR`（ホストの`load`が投げた） | 500（Gatewayの`internal_error`） |
| `load`の`HOST_ERROR`（upstreamが使えない） | 503 |
| `load`の`DEADLINE_EXCEEDED` | 503 |
| 出力のDLPが動かなかった（`DETECTOR_FAILED`・`DEADLINE_EXCEEDED`・`ABORTED`）で、ホストの`confirm`が今も決定が成り立つと答えた（`true`だけ） | 503（それ以外は404。行の有無を隠す。G1-02dの規則） |
| 他の拒否すべて | 404（行の有無と拒否を区別しない） |

`confirm`は凍結した`{ policyRef, accessEpoch, resourceVersion, signal }`を受ける。ないか、`true`以外を返すか、投げれば404である。

### 3.5 `upstreamLoad`と`fixedRoute`（ADR-060 §5、§2）

- `upstreamLoad(upstream, endpoint, toLoaded, { params? })`は、setupの`load`に渡す凍結した値を返す。引数は作るときに検査する（`TypeError`）。
- **呼ぶ前の拒否:** 読取りのたびに、その時の主体とepochで`planAccess`（読取りのprofileの型とaction）を呼ぶ。`ok`以外は、upstreamを呼ばずに読込みが`undefined`、答えは404で、`settled`に`upstream: 'refused_before_call'`と`planReasonCode`を渡す。ただし`deny`の`STALE_CONTEXT`は拒否しない: `enforceRead`が主体を更新してもう1度決める、普通の読取りと同じ扱いにする。
- 呼出しの引数は`{ id }`か、ホストの`params({ id, principal })`。
- 結果: `ok`は`toLoaded(value, { id, principal })`（`undefined`は404、投げれば500）。`not_found`は404。`unavailable`と`deadline`は503。要求自身のabortは、`enforceRead`が終わらせる（404）。
- **G04:** 最終の検査が`'stale'`なら、`enforceRead`は1回だけ読み直し、upstreamをもう1度呼ぶ。2回目の`planAccess`は、`refreshPrincipal`で更新した主体で行う（もう許されない主体なら、2回目を呼ばずに404）。
- `fixedRoute({ path, body })`は、登録のときに決めたJSONの値（plainなobjectと配列、`toJSON`なし、深さ64・node 10,000まで、bytesで64 KiBまで＝`MAX_FIXED_BYTES`）を1度だけbytesにし、すべての要求にその200を返すGETである。pathに引数を持てず、要求の何も答えに入らない。認証はGatewayが先に行う。

### 3.6 参照ホスト

- チケットのGET（`/v1/tickets/:id`）は`readRoute`になった。`prepare`は、要求ごとのsetup（policy・読取りのprofile・出力のDLP・主体・`load`・最終の検査・`confirm`・`settled`）を、G1-02dのhandlerと同じ手順で作る。ログとshadowの比較は`settled`で行う（ログの形はG1-02dと同じ）。
- `createHost`の`upstreamResources`で、upstreamを読込みにする型を足せる。型は`{ path, type, protections, load: upstreamLoad(...), dlp? }`で、pathは他の型と重ならず、ホスト自身のrouteの先頭のsegment（`operations`・`policies`）でもないこと（`TypeError`。PR #89のレビュー: 書込みやPAPがなくても予約する。upstreamの型のGETは他のrouteより先にGatewayへ送るので、重なれば`GET /v1/operations/:id`や`GET /v1/policies/active`に届かなくなる）。Gatewayへの振り分けは、チケットとupstreamの型のpathの前置で行う。
- upstreamの型の最終の検査は、policyとepochだけを見る（upstreamの行のversionは、ホストが持っていない）。`confirm`は、今の主体がactiveで、所属があり、決定のepochとpolicyのままであることを見る。
- `upstreamTicketOf(value, { id, principal })`は、upstreamの値が、要求したIDと主体のtenantを持つplainなobjectで、versionが文字列のときだけチケットを作る。属性（ownerId・restricted・status・priority）は、JSONの型が合うものだけを使う。合わない値は`undefined`（404）。
- Gatewayの`metrics`はホストの指標（`gateway_answer`を足した）に送る。

### 3.7 印のimport元の規則（`scripts/check-boundaries.mjs`）

- `packages`・`examples`・`test`・`scripts`の下のソース（node_modules・dist・.gitを除く）で、`@accesskit/gateway/route`、Gatewayの`dist/`・`src/`への深いpath、相対pathで`mark`のファイルに届くimportは、`MARK_IMPORTERS`（`packages/facade/src/`・`packages/gateway/test/`・`scripts/package-check.mjs`）とGatewayの`src/`の外では違反にする。
- `scripts/package-check.mjs`は、公開する`./route`の束の大きさを測るために含めた（ADR-060 §2の「facadeとGatewayの試験だけ」に、検査の道具を1つ足した）。
- facadeのパッケージの規則: pure、依存はgateway・enforcement・core・protector-jsonだけ、libは`dom`。

## 4. 試験

### 4.1 Gateway（`packages/gateway/test/mark.test.mjs`、6件）

| 試験 | 確かめたこと |
|---|---|
| 印のないrouteは作らない | 印のないrouteと、印のあるrouteの展開は`TypeError`。印のあるrouteは登録される |
| 凍結した複製 | `markRoute`の結果は凍結した複製で、元のhandlerを差し替えても答えは変わらない。2回印を付けてもよい |
| 形の検査 | plainでない・知らない項目・`handle`が関数でないものは`TypeError` |
| `gateway_answer` | 200・404・401・405・414・500などのlabels（登録した型か`unmatched`と、statusの文字列）、同時実行の上限の503はそのroute、遅いhandlerの200 |
| portの例外 | 投げる・rejectする・奇妙なthenableのportは答えを変えない。形の違うportは`TypeError` |
| `./route` | `dist/mark.js`にimportがない。package.jsonのexportの項目 |

### 4.2 facade（`packages/facade/test/read.test.mjs`、20件）

型つきのcatalog（`test/support/typed-catalog.mjs`）、本物の`createGateway`、loopbackの`node:http`のupstreamと`createUpstream`で試験する。

| 試験 | 確かめたこと |
|---|---|
| 公開の面 | 3つのbuilderと凍結した定数 |
| deliver | 200で封印したbytesそのもの、`ETag`は決定のversion |
| 拒否は同じ404 | 行がない・別の所有者・別のtenant・最終の検査・2回の`stale`など10通りが、同じ本文の404 |
| `stale`の後の読み直し | 2回目の読込みのbytesを返す（G04） |
| 500 | 読込みや`prepare`の例外、必須の関数のないsetup。例外の文は出ない |
| 404で何も呼ばない | `prepare`の`undefined`。257文字のIDはホストを呼ばない |
| 締切と取消し | 読込み中の締切は503、要求のabortは404で以後何も呼ばない |
| 出力のDLP | 動かなかったDLPは、`confirm`が`true`のときだけ503 |
| `settled`と指標 | `settled`の例外は答えを変えない。段の指標はrouteのportに届く |
| 引数の検査 | `readRoute`・`upstreamLoad`・`fixedRoute`の誤りは作るときに`TypeError` |
| 印 | facadeのrouteを`createGateway`が受け、その展開は受けない |
| `fixedRoute` | 登録のときのbytesを毎回返し、認証は先に行う |
| upstream: ok | tenantとIDだけが引数 |
| upstream: 呼ぶ前の拒否 | grantのない主体・activeでない主体・別のtenantは、upstreamに要求が届かずに404（S24） |
| upstream: 古いepoch | 呼ぶ前には拒否せず、`enforceRead`が更新してもう1度決める |
| upstream: 答え | `not_found`は404。500・302・gzip・不正なJSON・締切は503 |
| upstream: `toLoaded` | `undefined`は404、投げれば500 |
| G04: 呼出し中の変化 | 最終の検査が`stale`になり、upstreamをもう1度呼ぶ |
| G04: 更新した主体 | 2回目は更新した主体で計画し、もう許されない主体なら2回目を呼ばずに404 |
| G04: abort | 要求のabortがupstreamに届き（接続が閉じる）、その後の答えは使わない |

### 4.3 参照ホスト（`examples/reference-host/test/upstream.test.mjs`、8件）

mockのupstream（`/api/tenants/:tenant/tickets/:id`）は、参照ホストのstoreと同じ行をJSONで返す。

| 試験 | 確かめたこと |
|---|---|
| 同じ答え | すべての主体とIDで、`/v1/remote-tickets/:id`が`/v1/tickets/:id`とbytesまで同じ答え |
| 呼ぶ前の拒否 | 退職した主体（`INACTIVE`）と別のtenantの主体は、upstreamを呼ばずに404。理由はログだけ |
| 使えないupstream | 500とgzipは503で、相手の答えは何も出ない。404は404 |
| 別のtenantの値 | 別のtenantのチケットを返す誤ったupstreamは、決定の前に404（`upstreamTicketOf`） |
| G04 | 呼出し中に主体が昇格すれば最終の検査が`stale`になり、upstreamを2回呼び、2回目の答えを返す。変化がなければ1回 |
| `gateway_answer` | ホストのportに、登録した型（または`unmatched`）とstatusで届く |
| `upstreamResources`の検査 | 形の誤りと、チケットのpath・旧入口の型のpath・ホストのroute（`operations`・`policies`）との重なりは`TypeError` |
| host authorizationとの合成 | Gatewayのチケットの読取りでも、答えるのは両方が許すときだけ。AccessKitが許しホストが拒否する（最終の検査）、AccessKitが拒否しホストが許す（authorize）の差を`shadow_diff`に記録し、一致は記録しない（I1-08c） |

既存の参照ホストの試験（G1-02dのチケットのGETを含む）は、facadeへの移行の後もすべて通った（§6）。

## 5. 欠陥注入

### 5.1 G1-03c（`node scripts/fault-injection.mjs G1-03c --allow-dirty --json <file>`）

段は、build（`tsc -b packages/gateway packages/facade`）→ `mark.test` → `facade.test` → `host.test`（参照ホストの`upstream`・`gateway`・`dlp`・`shadow`の試験）→ `boundaries.test`。node の試験はすべて`--test-timeout=30000`。baselineはpassした。36件のすべてを検出した。等価はない（PR #89のレビューで足した#30を含む）。

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | 印のないrouteを受ける | 検出（mark.test） |
| 2 | markRouteが複製せず元のrouteに印を付ける | 検出（mark.test） |
| 3 | markRouteが知らない項目を通す | 検出（mark.test） |
| 4 | 答えを数えない | 検出（mark.test） |
| 5 | routeの名を数えた値に入れない | 検出（mark.test） |
| 6 | 405をそのpathのrouteで数える | 検出（mark.test） |
| 7 | 観測の口の例外が答えを壊す | 検出（mark.test） |
| 8 | metricsの形を確かめない | 検出（mark.test） |
| 9 | readRouteに印を付けない | 検出（facade.test 16件） |
| 10 | 最終の検査をenforceReadに渡さない | 検出（facade.test 5件） |
| 11 | 最終の検査のないsetupを受ける | 検出（facade.test） |
| 12 | ETagをdecisionのversionから取らない | 検出（facade.test 4件） |
| 13 | 読込みのhost errorを404にする | 検出（facade.test 2件） |
| 14 | upstreamのunavailableを500にする | 検出（facade.test） |
| 15 | 読込み中の締切を404にする | 検出（facade.test 2件） |
| 16 | DLPが使えないときconfirmを見ない | 検出（facade.test） |
| 17 | confirmのtrue以外も503にする | 検出（facade.test） |
| 18 | IDの長さを見ない | 検出（facade.test） |
| 19 | prepareの例外を404にする | 検出（facade.test） |
| 20 | settledの例外が答えを壊す | 検出（facade.test） |
| 21 | 呼ぶ前にplanAccessで拒否しない | 検出（facade.test 2件） |
| 22 | STALE_CONTEXTも呼ぶ前に拒否する | 検出（facade.test） |
| 23 | 読み直しで古い主体のまま計画する | 検出（facade.test） |
| 24 | ホストのparamsを使わない | 検出（facade.test 8件） |
| 25 | fixedRouteが要求ごとに本文を作る | 検出（facade.test） |
| 26 | fixedRouteがpathの引数を許す | 検出（facade.test） |
| 27 | ホストがGatewayの答えを数えない | 検出（host.test） |
| 28 | upstream型の要求をGatewayへ送らない | 検出（host.test 6件） |
| 29 | upstream型のpathがstoreの型と重なっても作る | 検出（host.test） |
| 30 | upstream型のpathがホストのrouteと重なっても作る | 検出（host.test） |
| 31 | upstream型の最終の検査がepochを見ない | 検出（host.test） |
| 32 | upstreamの他のtenantの値を受ける | 検出（host.test） |
| 33 | チケットのDLPのconfirmを渡さない | 検出（host.test 4件） |
| 34 | Gatewayの読取りでshadowの差を記録しない | 検出（host.test） |
| 35 | ./routeのimportを境界で見ない | 検出（boundaries.test） |
| 36 | packages/の下をすべて境界の外にする | 検出（boundaries.test） |

### 5.2 1回目の実行で分かったこと

1回目（35件）は、33/35を検出し、2件を見逃した。どちらも試験の穴で、コードは変えていない。

- #29「upstream型のpathがstoreの型と重なっても作る」: 試験はチケットのpath（`tickets`）との重なりだけを見ていた。その場合はGateway自身のrouteの重なりの検査が先に`TypeError`を投げるので、ホストの検査を外しても試験は通った。旧入口の型（Gatewayにないpath）との重なりを試験に足した。
- #33「Gatewayの読取りでshadowの差を記録しない」: host authorizationを持つチケットの型を、Gateway経由で読む試験がなかった（shadowの試験は旧入口の`/v1/projects`だけ）。§4.3の「host authorizationとの合成」を足した。

2件を足した後、全件を回し直した（上の表）。

### 5.3 G1-02d（置換の元の文の更新）

G1-02dの一覧のうち5件は、置換の元の文がこのdeltaで変わった（振り分けが`gatewayPrefixes`になった、ETagと`host_error`のログがfacadeと`guarded`に移った）ので合わせた。「ETagを返さない」はfacadeの`read.ts`への欠陥になり、buildの段はfacadeも作る。回し直した結果、同値でない15件すべてを検出し、同値の1件は検出されなかった（G1-02dの記録と同じ）。baselineはpassした。

## 6. その他の検証

| コマンド | 結果 |
|---|---|
| `pnpm test` | 716/716 pass（typecheck、生成物の検査、`check:boundaries`、欠陥注入の一覧の試験を含む。G1-03bの後は681） |
| `pnpm package:check` | exit 0、failuresなし |
| tarball | `@accesskit/gateway`: 16ファイル、24,708 B（G1-03bで22,659 B）。entryは`index`・`json`・`mark`・`upstream`。`@accesskit/facade`: 8ファイル、6,926 B |
| 束（neutral platform） | `./route`（`gateway-route`）は551 B、gzip 323 B、module 1（`dist/mark.js`だけ）。facadeの束は34,583 B、gzip 10,708 B、module 22（facade・Gatewayの`dist/mark.js`・enforcement・protector-json・core）で、Honoを含まない。`createGateway`の束は33,410 B（gzip 13,026 B。G1-03bで32,666 B）、`./json`（1,720 B）と`./upstream`（10,367 B）は変わらない |
| 消費者 | `test/consumer/app.mjs`: facadeとGatewayの公開の面、印のないrouteの`TypeError`、facadeのrouteを通したGatewayの200・`ETag`・401・404・405、`fixedRoute`、`gateway_answer`、`./route`・`./upstream`・facadeが消費者のnode_modulesから解決されること、`dist/mark.js`などの深いimportの拒否。`test/consumer/gateway.ts`の型検査: `readRoute`・`upstreamLoad`・`fixedRoute`・`GatewayMetricsPort`、`finalCheck`のないsetupは型の誤り |
| `pnpm audit` | No known vulnerabilities found |
| `git diff --check` | 問題なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | 29件OK |

PostgreSQLの試験（`pnpm run test:postgres`）は実行していない。このdeltaは、PostgreSQLを使う部品を変えていない。

## 7. 依存差分

外部の依存は増えない。新しいworkspaceのパッケージ`@accesskit/facade`（private、実行時の依存はpeerのgateway・enforcement・coreだけ。protector-jsonは型）と、参照ホストからの`workspace:*`の依存を足した。`pnpm-lock.yaml`の差分は、workspaceのlinkだけ（+24行）。

## 8. 安全上の残余リスク

- **印はホストのコードへの防御ではない:** 同じprocessのコードは、facadeを通して任意の`prepare`を書ける。印が防ぐのは、段を通らないrouteをGatewayに登録する誤りである（ADR-060 §2）。`check-boundaries`の規則は、リポジトリの中のimportだけを見る。
- **ホストの`prepare`と`confirm`:** policy・profile・主体の読み方と、DLPが動かなかったときに503とするかは、ホストの関数に従う。facadeは、`confirm`が`true`を返したときだけ503にする。
- **upstreamの型の最終の検査:** 参照ホストは、upstreamの行のversionを持たないので、最終の検査はpolicyとepochだけを見る。upstreamの側で行が変わっても、`stale`にならない。
- **呼ぶ前の拒否の範囲:** `planAccess`は行に依らない拒否（grant・active・tenant・明示のdeny）だけを見る。行に依る拒否は、upstreamを呼んだ後に`enforceRead`が決める（どちらも404）。
- **名前解決とネットワークの出口:** G1-03bと同じく、配置の要件である（05 §1）。

## 9. 次

- G1-03d: `writeRoute`と参照ホストのPATCH（DOC-10 (a)のwrite）。
- G1-01e: JWKSの取得で`Accept-Encoding: identity`を送り、identityだけを受ける（DOC-14の案A）。
