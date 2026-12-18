# G1-02d | 参照ホストのチケットのGETを、Gateway経由にする（Bearer・JWT）

- 実施日: 2026-12-18 JST
- ブランチ: `g1/02d-gateway-ticket-get`（main `3a5b46f`の上）
- 位置付け: [ADR-059](../adr/ADR-059-hono-gateway.md) §8のG1-02dと、[DOC-09](DOC-09-external-review.md) §4.7で足した試験（旧`node:http`の入口に同じ経路が残らない）。G1-02dの前に置いたdelta（CI-02〜I3-04d）は終わっている。
- 関係: ADR-059 §3〜§8・DOC-10 (a)〜(e)、ADR-058 §3・§7、05 §1、06 S13、受入G05、12 INV-01・INV-11・INV-14
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、hono 4.13.23、@hono/node-server 2.1.11、jose（`@accesskit/identity-jose`の版のまま）

## 1. 変えたこと

- **チケットのGET（`GET /v1/tickets/:id`）は、Gatewayだけが答える。**
  - 参照ホストの`node:http`のserverは、`GET`で`/v1/tickets/`で始まる要求を、すべて`@hono/node-server`の`getRequestListener`でGatewayへ渡す。何が続いても渡す。pathの意味（正規の形、登録したroute）は、Gatewayだけが決める。
  - 旧入口の単一のGETの処理は、チケットの型では`404`を返すだけにした（振り分けがあるので届かない。防御の二重化）。他の型（Project など）の単一のGET、一覧、PATCH、`/v1/operations/:id`、PAPは、今までどおり旧入口とセッションのtokenで答える。
- **認証はBearer（JWT）。** `createBearerAuthenticator`（G1-02c）に、ホストが渡す`identity`（`createJwksVerifier(...).verify`と時計）と、ホストの主体の解決を渡す。
  - 解決は、検証した`{ profileId, issuer, subject }`を、ディレクトリの束縛で1つのtenantの1つの主体に結び付ける（`directory.bindIdentity`）。3つすべてが一致したときだけである。セッションがloginで1つのtenantに結び付くのと同じ形にした。
  - 束縛がない、またはその主体のそのtenantでのsnapshotが今ない（所属がない）なら401。セッションのtokenは形（JWSのcompact）が違うので、検証の前に401になる。
  - `identity`を渡さないホストでは、このrouteはいつも401である（他の入口はない）。
  - tokenからは、role・tenant・状態を何も取らない（ADR-058 §3）。要求ごとに、束縛した主体の今のsnapshotを読む。
- **答えは、旧入口と同じ関数で作る。** 単一のGETの手順（読込み・認可・保護・出力のDLP・最終の確認）を`answerRead`にまとめ、Gatewayのhandlerと旧入口（他の型）の両方がこれを呼ぶ。
  - 200の本文は封をしたbytesで、`ETag`は決定のversion（DOC-10 (b)）。404・503の本文は`{code, correlationId}`で、correlation IDはGatewayのもの。
  - 読込みのホストの誤りは、handlerが例外を投げ、Gatewayの500（`internal_error`）になる。handlerのその他の例外は、ホストのログに`host_error`（correlation ID、例外の名前だけ）を残してから投げる。
  - ホストのログは、今までどおりrouteの結果（`deliver`・`refused`と証跡、`no_policy`）を受ける。Gatewayの事象は、その種類を`result`にして受ける（`handler_error`は、handlerが記録済みなので受けない）。
- **要求の主体（caller）:** `readItem`・最終の確認・DLPの後の確かめは、セッションのtokenの代わりにcallerを受ける。
  - セッションのcallerは、今までどおりセッションのsnapshotを使い、古ければセッションのsnapshotを入れ替える。
  - Bearerの要求のcallerは、認証のときに読んだsnapshotを、その要求の間だけ持つ。古ければ（epochが変われば）、その要求の中で読み直す。要求をまたいでsnapshotを持たない。
- **締切:** ホストの`deadlineMs`を、Gatewayの`limits.deadlineMs`に渡す。そのため、`deadlineMs`はGatewayの範囲（100〜60,000 ms）でなければ`createHost`が`TypeError`になる。
- **Gatewayの締切の理由（`@accesskit/gateway`の変更）:** 締切のabortの理由を`TimeoutError`（`DOMException`）にした。今までは理由のないabort（`AbortError`）で、`@accesskit/enforcement`は締切をクライアントの中止（`ABORTED`）と区別できなかった。参照ホストの試験（E04）で見つかった。
- **JSONの検査（ADR-059 §5、DOC-10 (c)）:** 参照ホストの`hasDuplicateKeys`を消し、`@accesskit/gateway/json`の`parseStrictJson`に置き換えた。
  - PATCH・PAPの本文: 上限は今までと同じ（深さ16、値10,000）。fatalなUTF-8（BOMは拒否）、重複キー、深さ・値の数、`JSON.parse`を、1回の走査と1回の解析で行う。数え方は前と同じである（`json.ts`はこの検査を上げたもの）。
  - 保存したpolicy文書（`documentOf`）: Gatewayの最も広い上限（深さ64、値1,000,000）で読む。BOMの拒否とdigestは今までどおり。誤りの文は「not strict JSON」に変わった（PAPは理由を`document`に丸めるので、答えは変わらない）。

## 2. 変更範囲

| ファイル | 内容 |
|---|---|
| `examples/reference-host/src/host.mjs` | 振り分け、Gateway（`gatewayOf`）、`answerRead`、caller、`identity`の受取り、本文の`parseStrictJson` |
| `examples/reference-host/src/directory.mjs` | 識別子の束縛（`bindIdentity`・`identity`） |
| `examples/reference-host/src/policy.mjs` | `hasDuplicateKeys`を消し、`documentOf`を`parseStrictJson`に |
| `examples/reference-host/package.json` | 依存に`@accesskit/gateway`・`@accesskit/identity-jose`（workspace）と`@hono/node-server` 2.1.11 |
| `packages/gateway/src/index.ts` | 締切の理由を`TimeoutError`に |
| `packages/gateway/test/gateway.test.mjs` | 締切でhandlerのsignalの理由が`TimeoutError`であること |
| `examples/reference-host/test/idp.mjs`（新規） | 合成のIdP（ES256の鍵、token profile、本物の`createJwksVerifier`、tokenの発行と束縛） |
| `examples/reference-host/test/gateway.test.mjs`（新規、8件） | §3.1 |
| `examples/reference-host/test/*.test.mjs`（11ファイル） | チケットの単一のGETだけ、セッションの主体のJWTを送る。変わった振る舞いの期待を改めた（§3.2） |
| `scripts/faults/G1-02d.mjs`（新規）、`scripts/faults/G1-02e.mjs`、`test/scripts/fault-injection.test.mjs` | 欠陥注入（§4）。G1-02eの1件の探す文字列を、締切の理由の変更に合わせた |
| `pnpm-lock.yaml` | 参照ホストのimporterに依存3つ（9行）。新しいパッケージはない |

## 3. 試験

### 3.1 `examples/reference-host/test/gateway.test.mjs`（新規、8件）

| 試験 | 確かめたこと |
|---|---|
| 直接の経路との答えの一致 | 同じstore・policy・profileで、同じ型を別のpath（`/v1/direct-tickets`）で旧入口に置いたホストと比べた。7人×7つのID（49組）で、status、`content-type`・`cache-control`・`x-content-type-options`・`ETag`、200の本文のbytes、エラーの本文（correlation IDを除く）が同じ |
| Bearerだけが入れる | ヘッダーなし・セッションのtoken・束縛のない主体・同じkidの別の鍵・期限切れ・別のaudience・別のissuerは、どれも401（`unauthenticated`、`WWW-Authenticate: Bearer`）。`identity`のないホストは401。JWKSに届かないIdPは503 |
| 直接の経路がない（G05） | 生のrequest target 16種（query、末尾の`/`、`//`、`%74`・`%2D`、`.`・`..`、`#`、大文字、`;`、絶対形式、`%00`・`%2F`）×method 4つ（GET・HEAD・POST・PATCH）×資格2つ（セッション・JWT）の128要求。200はJWTのGETの`/v1/tickets/t-1`と`/v1/tickets/./t-1`だけ（`.`はadapterのURL解析が先に解く。DOC-10 (e)）。他の要求の本文に、チケットの題は出ない。セッションのtokenは一覧（旧入口）では今までどおり使える |
| 要求の中で古くなったsnapshot | 認証の後、読取りの前に役割が変わる。その要求の中で読み直され、新しい役割で答える（`retry: 'authorize'`）。既存ホストの認可（agentだけ許す）も、最終の確認で読み直したsnapshotを見る |
| snapshotのない主体 | 束縛はあるが、そのtenantで今snapshotがない主体は401 |
| ホストのログ | 404の要求は、routeの結果1件だけで、correlation IDはGatewayの答えと同じ。handlerの例外は500で、本文に例外の内容は出ず、ログは`host_error`の1件だけ（二重にしない）。読込みの誤りは`refused`/`load`/`HOST_ERROR`と500 |
| 締切の範囲 | `deadlineMs` 99と60,001は`TypeError`、100は受ける |
| 束縛 | 所属のないtenantへは束縛できない。同じ識別子を2度は束縛できない。束縛は凍結されている |

### 3.2 既存の試験の改め

チケットの単一のGETだけ、試験の補助関数が、セッションのtokenの代わりに、そのセッションの主体とtenantに束縛したJWTを送る（`idp.mjs`の`gatewayToken`）。他のrouteは、今までどおりセッションのtokenである。期待を改めたのは次で、どれもGatewayに移ったことによる振る舞いの違いである。

| 試験 | 前 | 後 | 理由 |
|---|---|---|---|
| `host.test`: queryのある単一のGET | 404 | 400 | Gatewayは宣言していないqueryを400にする（ADR-059 §3） |
| `host.test`: login後の役割の変更、tenantのepochの上げ | 古いsnapshotを読み直す（`retry: 'authorize'`） | 次の要求は新しいsnapshotで決まり、読み直しはない | Bearerの要求は、要求ごとに今のsnapshotを読む。要求の中で古くなる場合は`gateway.test`で確かめた |
| `tenant.test`: tenantのepochの上げ、所属の無効化 | 同上 | 同上 | 同上。epochは上げたtenantだけで変わることを、決定のepochで確かめた |
| `i1-gate.test`（I10、Ticket）: 変わった主体の次の単一の読取り | 毎回読み直す | 読み直しは0回 | 同上。Projectの経路（旧入口）は今までどおり毎回読み直す |
| `host.test`・`list.test`・`gate.test`: 締切 | 15・20 ms | 100 ms（遅い読込みも伸ばした） | ホストの締切はGatewayの締切でもあり、100 ms以上 |
| `tenant.test`: timerが残らない | `deadlineMs` 600,000 | 60,000 | Gatewayの範囲 |
| `host.test`: E04の証跡 | `DEADLINE_EXCEEDED` | 同じ | Gatewayの締切の理由を`TimeoutError`にした（§1）。直す前は`ABORTED`だった |
| `dlp.test`: DLPの後の確かめが締切に間に合わない | GETもPATCHも404 | GETは503、PATCHは404 | Gatewayは、締切を過ぎればhandlerに関わらず503で答える（ADR-059 §4）。§6の残余リスク |
| `host.test`: policy文書の重複キー・不正なUTF-8 | `duplicate keys`・`TypeError` | `not strict JSON` | `parseStrictJson`に置き換えた |

## 4. 欠陥注入

`scripts/faults/G1-02d.mjs`（16件、うち同値1件）。段は、build（`tsc -b packages/gateway`）、Gatewayの`gateway.test`、参照ホストの`gateway.test`・`host.test`・`dlp.test`・`write.test`・`pap.test`。

- 振り分け（4件）: 振り分けない、正規のpathだけを送る、振り分けず旧入口も答える、旧入口の拒否を外す（同値: 振り分けがすべてのGETを送るので届かない）。
- 認証と束縛（2件）: token profileを照合に入れない、snapshotのない主体も認証する。
- caller（2件）: 要求のsnapshotを読み直しで置き換えない、今の主体の代わりに要求のsnapshotで確かめる。
- 答えとログ（4件）: `ETag`を返さない、handlerの例外を記録しない、二重に記録する、締切を渡さない。
- JSON（3件）: 本文の深さを1つ緩める、本文を`JSON.parse`だけで読む、policy文書を`JSON.parse`だけで読む。
- Gateway（1件）: 締切の理由を`TimeoutError`にしない。

結果は、同値でない15件すべてを検出した。同値の1件は、検出されなかった（想定どおり）。baselineは7段ともpassした。検出した段は、参照ホストの`gateway.test`が10件、`dlp.test`・`host.test`が1件ずつ、`write.test`が2件、Gatewayの`gateway.test`が1件である。

同じソースを書き換える既存の一覧も、この変更の上で流し直した。D2-03c 8/8、G1-02b 35/35、G1-02c 22/22、G1-02e 21/21で、どれもbaselineがpassした。G1-02eは、探す文字列を1件直した後の結果である。

## 5. 検証

| コマンド | 結果 |
|---|---|
| `pnpm test`（typecheck、`check:generated`、`check:boundaries`、DBなしの全試験） | 662件中662件pass（654件に、参照ホストの`gateway.test`の8件を足した。Gatewayの試験は件数を変えず、1つの検査を足した） |
| `pnpm run test:postgres`（実PostgreSQL 17.12） | 90件中90件pass（変更なし） |
| 欠陥注入（`--allow-dirty`、commit前の作業ツリーで実行） | G1-02d 15/15（同値1）、D2-03c 8/8、G1-02b 35/35、G1-02c 22/22、G1-02e 21/21 |
| `pnpm run package:check` | exit 0、failuresなし。`@accesskit/gateway`のtarballは15,091 B。`createGateway`の束は32,666 B（gzip 12,740 B。G1-02eでは32,604 B・12,705 B）。`gateway-json`は1,720 B（gzip 864 B、変わらない） |
| `pnpm audit` | 既知の脆弱性なし |
| `git diff --check` | 問題なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1/`） | 29件中29件OK |
| 試験の後のcontainer（`org.accesskit.owner`のlabel） | 0件 |

- **benchは実行していない:** `bench/list.mjs`は一覧と旧入口だけを使い、この変更の経路を通らない。

## 6. 安全上の残余リスク

- **2つの資格:** クライアントは、チケットのGETにはJWT、他のrouteにはセッションのtokenを使う。残りのrouteをGatewayへ移すのはG1-03以降である。
- **束縛は合成:** 識別子の束縛は、セッションと同じくメモリにある（試験の管理用）。実際のホストは、自分の利用者の表で`subject`を主体に解決する。束縛は1つのtenantに限るので、複数のtenantに所属する主体は、tenantごとに別の識別子が要る。
- **段の合成はホストのhandler:** 認可・保護・DLP・最終の確認は、今も参照ホストのhandlerが`enforceRead`で行う。段を省けない形は、G1-03の層で作る（DOC-10 (a)）。
- **締切とDLPの後の確かめ:** DLPの検出器が失敗し、その後の確かめ（行の読直し）が締切に間に合わないと、Gatewayの503になる。旧入口では404だった。確かめが遅れるのは行があり、AccessKitが許したときだけなので、締切の時間をクライアントが操れるなら、行の有無の手掛かりになりうる。行の読込みそのものが締切を過ぎたときも503なので、503だけでは決まらない。
- **pathの文字:** Gatewayは、pathの段をRFC 3986のunreservedの文字だけで受ける。`%`でencodeしたIDや、他の文字（`:`・`@`など）を含むIDは、このrouteでは読めない（404）。旧入口はdecodeしてから見える ASCIIを受けていた。閉じる側の違いである。
- **半分閉じた接続:** 生のsocketで、要求を書いた後に書込み側を閉じる（half-close）と、認証を待つ要求の答えが返らなかった（試験の作成中に観察した。@hono/node-server 2.1.11。原因は調べていない）。試験は接続を閉じずに答えを待つ形にした。
- **同時数:** Gatewayの既定（64）のままにした。G1-02cの記録は、G1-02dで上流の数と合わせて見直すとしたが、参照ホストにはまだ上流がない（G1-03）。G1-03で見直す。
- **policy文書の上限:** 保存したpolicy文書に、深さ64・値1,000,000の上限が新しく掛かる。これを超える文書は、今まで読めたが、今は読めない（閉じる側）。

## 7. 依存差分

- `examples/reference-host`（private、example）の依存に、`@accesskit/gateway`・`@accesskit/identity-jose`（workspace）と`@hono/node-server` 2.1.11（正確な版）を足した。`@hono/node-server` 2.1.11はG1-02bから試験の依存としてlockにある。新しいパッケージ・版はlockに入っていない（`pnpm-lock.yaml`は参照ホストのimporterの9行だけ）。
- 製品パッケージの依存は変わらない（ADR-059 PO決定2: 製品は`@hono/node-server`に依存しない）。

## 8. 次

- G1-03: upstreamの呼出しと、段を合成する層（DOC-10 (a)）。残りのrouteのGatewayへの移行、同時数の見直し、ページの大きさ（04 §5）、一覧の計数（DOC-09 M-2(3)）も、ここで扱う。
