# ADR-058 | joseによるidentity adapter（固定のtoken profile、JWKSの取得とキャッシュはAccessKitが持つ）

- Status: accepted（DOC-07、2026-12-17 PO決定。提案どおり: 置き場所は新しいパッケージ`@accesskit/identity-jose`、profileに`tokenType`を必須、issuerが複数のときは案A、`maxStaleMs`は既定1時間・上限24時間）。起案: G1-01a、2026-12-17。DOC-14の改め案（JWKSの答えの`Content-Encoding`）は、2026-12-18 PO決定で案A（identityだけ。G1-01eで実装した）
- Date: 2026-12-17
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 05 §1（認証（jose））、02の表（JWT/JWKS: jose。issuer/audience/alg固定、exp/nbf、鍵ローテーション、キャッシュとネットワーク制限）、06 S04、受入G01・G02、ADR-019（依存の導入）、ADR-002（純粋coreとadapter）、ADR-014（`principalKinds`とID名前空間）、ADR-032（参照ホストの主体snapshot）、ADR-018（MetricsPort）、12 INV-01・INV-14

## Context

G1は、限定APIのGatewayである（05 §1）。最初のdelta G1-01は、server-to-serverのBearer token（JWT）を検証するidentity adapterで、受入は2つある。

- **G01:** 署名・iss・aud・exp・用途が不正なtokenを拒否する。
- **G02:** JWKSの取得先を固定し、知らない鍵・期限切れの鍵を拒否する。

05 §1の要求は次のとおり。

- issuer・audience・許可alg・JWKS URLを、管理者の設定に固定する。JWTの中のURLやHTTPヘッダーで、鍵の取得先を決めない。
- 署名・iss・aud・expを必ず検査し、nbf・sub・tokenの用途（access token profile）も検査する。ID tokenをAPIのaccess tokenとして扱わない。issuerが複数あるときは、明示したprofileに照合する。
- JWKSの取得は、許可先を固定し、締切・大きさの上限を持ち、redirectに従わない。鍵のキャッシュと失効を実測する。鍵の更新に失敗したとき、既存の鍵をいつまで使うかを定め、知らない鍵を許さない。未検証のdecodeを信頼しない。
- subjectからホストの主体への解決の後に、disabled・所属・権限epochを確かめる。JWTのclaimだけでrole・tenantを決めない。

G1-01aで、jose 6.2.19（14日ルールを満たす最新の版）を調べた（[記録](../measurements/G1-01a-jose-dependency.md)）。

- **依存:** MIT、依存0、Web API版。既知のadvisoryは旧版だけ。保守者は1人。
- **検証（`jwtVerify`）:** 要求に合う。ただし`exp`は`requiredClaims`に入れないと必須にならない。`alg`は渡した一覧に絞れる（`none`は常に拒否）。`typ`を照合できる。検証の時刻（`currentDate`）を外から渡せる。
- **JWKSの取得（`createRemoteJWKSet`）:** redirectに従わず、締切もある。ただし次の3つが要求に足りない。
  - 応答を`response.json()`で読むので、bytesの上限がない。
  - Content-Typeを検査しない。
  - キャッシュが古いときに取り直しに失敗すると、検証は失敗する。既存の鍵を期限つきで使い続ける仕組みはない。時計は`Date.now()`で、外から渡せない。

## Decision

### 1. 置き場所は新しい製品パッケージ`@accesskit/identity-jose`

- **依存:** `jose`（正確な版、`dependencies`）だけ。`@accesskit/core`には依存しない（結果はホストの主体ではない。§3）。
- **G1-02のHonoのパッケージと分ける:** Honoを使わないホストも、検証だけを使える。joseの保守が止まったとき（記録§5）に、このパッケージだけを差し替えられる。
- **joseの型を外に出さない:** 公開APIの型はAccessKitの型だけにする。
- **2つのentry:**
  - `.`（検証）: pure package。時計・乱数・I/Oを使わない。検証の時刻と鍵の集合を引数で受け取る。
  - `./jwks`（JWKSの取得とキャッシュ）: I/Oを持つ。締切は`AbortSignal.timeout`だけ（`check:boundaries`の`deadlineIn`、ADR-057 §4と同じ）。時計はホストが渡す（`now: () => number`）。
- **配布:** neutral platformで束ねられることを、`package:check`で確かめる。

### 2. token profile（管理者の設定。作成時に検査）

| 項目 | 内容 |
|---|---|
| `id` | profileの名前（指標と監査に出すのはこれだけ） |
| `issuer` | 1つ。完全一致 |
| `audience` | 1つ以上。完全一致 |
| `algorithms` | 非対称の署名だけ（`RS256`・`PS256`・`ES256`・`EdDSA`の部分集合、空不可）。`HS*`は受け付けない（APIの側がtokenを作れる鍵になるため） |
| `tokenType` | ID tokenと区別する手段。`{ typ: 'at+jwt' }`（RFC 9068）か、`{ claim, equals }`（IdPのaccess tokenだけが持つclaimの値）のどちらか1つを必ず指定する（§POに決めてほしいこと 2） |
| `clockToleranceSeconds` | 0〜60。既定0 |
| `maxTokenAgeSeconds` | 任意。指定すると`iat`が必須になる |
| `jwks` | `{ url }`。`https:`だけ、固定（§5） |

検証（`verifyAccessToken(token, { profiles, keys, now })`）:

1. **入力の上限:** tokenは8 KiB以下のASCIIで、`.`で区切られた3つの部分（JWS Compact）。超えたら、decodeせずに拒否する。
2. **profileの選択:** 未検証の`iss`は、固定のprofileの一覧から1つを選ぶためだけに使う（§POに決めてほしいこと 3）。一致するprofileがなければ拒否する。作成時に、profileのissuerが互いに異なることを検査する。
3. **鍵の取得先をtokenから決めない:** ヘッダーに`jku`・`x5u`・`jwk`・`x5c`があれば拒否する。`crit`も、あれば拒否する（拡張は何も認識しない。G1-01bで具体化: joseの既定は、認識しない`crit`だけを拒否する）。鍵は、選んだprofileの鍵の集合（`createKeySet`。§5の「鍵の検査」を行う。G1-01bで検証の`.`に置いた）からだけ取る。
4. **algとkid（G1-01bで具体化）:** ヘッダーの`alg`は、profileの`algorithms`のどれかでなければならない（でなければ`algorithm`）。`kid`は必須で、profileの鍵の集合の鍵を指さなければならない（でなければ`unknown_key`）。
5. **joseの検証:** `jwtVerify`に`algorithms`・`issuer`・`audience`・`typ`（指定したとき）・`clockTolerance`・`maxTokenAge`・`currentDate`（ホストの時刻）を渡し、`requiredClaims`に`iss`・`aud`・`exp`・`sub`を入れる。`nbf`はあれば検査される。
6. **用途:** `tokenType`が`claim`のときは、検証の後にclaimの値を照合する。

### 3. 結果は閉じた形で、role・tenantを含めない

- **成功:** `{ status: 'verified', profileId, issuer, subject }`だけ。tokenの他のclaim（role・tenant・email・scopeなど）は返さない。
- **失敗:** `{ status: 'rejected', profileId, reason }`。`profileId`は、profileを選ぶ前の拒否では`undefined`（指標のため。G1-01bで具体化）。`reason`は閉じた一覧（`malformed`・`forbidden_header`・`unknown_issuer`・`algorithm`・`unknown_key`・`signature`・`claims`・`expired`・`not_yet_valid`・`token_type`。`algorithm`はG1-01bで足した）。joseのエラーのmessageは返さない。
- **鍵がない:** `{ status: 'unavailable', profileId }`（`.`ではprofileの鍵の集合が渡されないとき。`./jwks`では§5の期限を過ぎて使える鍵がないとき）。allowにはならない（INV-01）。
- **ホストの責任:** `subject`を、ホストの主体（ADR-032のsnapshot）に解決する。主体の種別（human・service、ADR-014）、disabled、所属、権限epochは、ホストのDBで確かめる。
- **HTTPの応答（G1-02で決める）:** `rejected`は401、`unavailable`は503。応答の本文に`reason`を出すかは、G1-02で決める。
- **記録（INV-14）:** 指標と監査に出すのは、profileの`id`と`reason`だけ。token、claimの値、`kid`、joseのmessageは出さない。

### 4. 時計

- 検証の時刻は、ホストが渡す。パッケージは時計を読まない（INV-19と同じ考え。試験で時刻を固定できる）。
- joseの`createRemoteJWKSet`は`Date.now()`を読むので、使わない（§5）。

### 5. JWKSの取得とキャッシュはAccessKitが持つ（`./jwks`）

joseには、鍵の集合から鍵を選んで検証することだけをさせる（`createLocalJWKSet`）。取得は次のとおり。

| 点 | 決め方 |
|---|---|
| 取得先 | profileの`jwks.url`だけ。`https:`だけ（loopbackの`http:`は試験の設定でだけ許す）。tokenやヘッダーからは決めない |
| redirect | 従わない（`redirect: 'manual'`）。200以外は失敗 |
| 締切 | 既定5,000 ms（`AbortSignal.timeout`） |
| 大きさ | 実際に読んだbytesで64 KiBまで。超えたらreaderを止めて失敗 |
| Content-Type | `application/json`か`application/jwk-set+json`だけ |
| Content-Encoding | 要求に`Accept-Encoding: identity`を送る。答えは`Content-Encoding`がないか`identity`だけを受け、他は本文を読まずに失敗（`encoding`）。DOC-14（案A）で決め、G1-01eで実装した（[記録](../measurements/G1-01e-jwks-identity.md)） |
| 解釈 | strictなJSON。`keys`の配列で、鍵は32個まで |
| 鍵の検査 | 公開鍵だけ（秘密の成分`d`・`p`・`q`・`dp`・`dq`・`qi`・`k`があれば集合ごと拒否）。`kty`は`RSA`（2048 bit以上）・`EC`（P-256）・`OKP`（Ed25519）。`kid`は必須で重複しない。`use`があれば`sig`だけ。profileの`algorithms`に合わない鍵は使わない |
| 更新 | 最後の成功から`refreshAfterMs`（既定10分）を過ぎたら、次の検証の前に取り直す。同時の取り直しは1つにまとめる |
| 知らない`kid` | 最後の取得から`cooldownMs`（既定30秒）を過ぎていれば、1回だけ取り直す。その後も知らなければ`unknown_key` |
| 更新の失敗 | 既存の鍵を、取り直しが必要になってから（最後の成功から`refreshAfterMs`の後）`maxStaleMs`（既定1時間、上限24時間）まで使う。過ぎたら`unavailable`（§POに決めてほしいこと 4）。G1-01cで具体化: 最初の版は「最後の成功から`maxStaleMs`」と書いていたが、次の行の「最長は`refreshAfterMs` + `maxStaleMs`」と合わないので、こちらに合わせた。失敗の後の取り直しも`cooldownMs`の間隔を空ける |
| 鍵の失効 | IdPがJWKSから鍵を外したら、次の取り直しの後はその鍵のtokenを拒否する。失効が反映されるまでの最長は`refreshAfterMs` + `maxStaleMs`（取り直しが失敗し続けたとき） |
| 指標 | `identity_jwks{profile, outcome}`（`ok`・`timeout`・`too_large`・`bad_status`・`encoding`・`bad_type`・`bad_json`・`bad_key`・`network`。`encoding`はDOC-14で足し、G1-01eで実装した）。URLと応答の本文は出さない |

DNS・ネットワークの出口の許可リスト、loopback・metadata・private宛への誤接続の防止は、配置の要件である（05 §1）。パッケージは許可したURLの文字列しか見ない。

G1-01cで具体化したこと:

- **API:** `createJwksVerifier({ profiles, fetch, observe?, timeoutMs?, maxBytes?, refreshAfterMs?, cooldownMs?, maxStaleMs? })`が`verify(token, now)`を返す。`fetch`はホストが渡す（`globalThis.fetch`でよい）。指標は`observe`に`{ profileId, outcome }`だけを渡す（例外は止める）。
- **取得を起こせるtoken:** まず新しい鍵だけで検証する。鍵を求める前に失敗したtoken（形・ヘッダー・issuer・alg・`kid`の欠落）は、取得を起こさない。
- **応答の検査:** Content-Typeのパラメーターは`charset=utf-8`だけを許す。宣言された`Content-Length`が上限を超えれば、読む前に`too_large`にする。本文はfatalなUTF-8でdecodeし、`JSON.parse`で解釈する（重複キーは検出しない。G1-01cの記録§9）。鍵の検査は`createKeySet`（G1-01b）である。
- **設定の範囲:** `timeoutMs` 100〜30,000、`maxBytes` 1,024〜1,048,576、`refreshAfterMs` 1,000〜86,400,000、`cooldownMs` 0〜3,600,000、`maxStaleMs` 0〜86,400,000。範囲の外は`TypeError`。

G1-01dで足したこと（外部レビューの指摘H-2の1と3、[DOC-09の記録§4.2](../measurements/DOC-09-external-review.md)）:

- **呼び手のsignal:** `verify(token, now, signal?)`。省略できる引数の追加で、今までの呼び方はそのまま動く。
  - signalが止めるのは、その呼び手の鍵の取得の待ちだけである。abortすると、その呼び手は`unavailable`を受ける。
  - 取得は要求の間で共有し（同時に1回）、取得自身の締切（`timeoutMs`）まで続く。同じ取得を待つ他の呼び手は、鍵を受け取る。
  - 取得を始める前にabort済みの呼び手は、取得を始めない（cooldownも使わない）。
  - 新しい鍵で済む検証と、鍵を求める前に失敗するtokenは、signalに関わらず今までと同じ結果になる。
  - AbortSignalでない値は`TypeError`。
- **本文の読取りの後始末:** 読取りを途中でやめるとき（上限・締切・ネットワーク・bytesでないchunk）は、readerをcancelし、必ず手放す。bytesでないchunk（ホストのfetchが返しうる）は`network`にする。
- **Bearer（ADR-059 §7）:** `createBearerAuthenticator`は、要求のsignalを`verify`の3つ目の引数に渡す。要求の締切で503になり、同時数の枠もそのとき戻る。

### 6. 試験と欠陥注入（受入）

- **G01（G1-01b）:**
  - 手元で作った合成の鍵とtokenで、署名・iss・aud・exp・nbf・alg・`typ`・用途・ヘッダー（`jku`など）・長さ・形の不正をそれぞれ拒否する。
  - `alg: none`、`HS256`（公開鍵をHMACの鍵にする混同）、ID tokenの形のtokenを拒否する。
  - 性質試験で、正しいtokenの任意の1 byteを変えたら拒否されることを確かめる。
  - 欠陥注入の一覧`scripts/faults/G1-01b.mjs`を作る（`requiredClaims`から`exp`を外す、`algorithms`を渡さない、未検証のclaimを返す、など）。
- **G02（G1-01c）:**
  - 実loopback HTTP（`node:http`）で、redirect・締切・64 KiBを超える応答・Content-Type・秘密の成分を含む鍵・`kid`の重複を拒否する。
  - 鍵のローテーション、知らない`kid`での取り直し（cooldownの間は取り直さない）、更新の失敗の間の`maxStaleMs`、その後の`unavailable`を、渡した時計で確かめる。
  - 欠陥注入の一覧`scripts/faults/G1-01c.mjs`を作る。

### 7. 参照ホストへの組込み

参照ホストへのBearerの組込みは、Honoのroute（G1-02）と一緒に行う。G1-01b・cは、パッケージとその試験だけを作る。

## 改め案（DOC-14、2026-12-18 PO決定）

JWKSの答えの`Content-Encoding`についての、このADRの改め案である（[DOC-14の記録](../measurements/DOC-14-jwks-encoding.md)）。2026-12-18、POは(a)を案A（identityだけ）に決めた（「POに決めてほしいこと」5）。§5の表とCompatibilityの文は、決定に合わせて改めた。DOC-07の1〜4は変えていない。実装はG1-01eで行い、2026-12-19に実装した（[G1-01eの記録](../measurements/G1-01e-jwks-identity.md)）。以下は、決める前の案を、比べた記録として残す。

### (a) JWKSの答えの`Content-Encoding`（決定: 案A）

今の取得（G1-01c）は`Accept`だけを送り、答えの`Content-Encoding`を見ない。そのため:

- fetchの既定の`Accept-Encoding: gzip, deflate`が送られ、求めに応じてgzipで答えるIdPの本文を、fetchが展開して受ける。大きさの上限（64 KiB）は展開した後のbytesで数えるので、gzipの爆弾は`too_large`で止まる（DOC-14 §2.1）。
- fetchが知らない`Content-Encoding`（`compress`・`foo`など）の本文は、展開されずにそのまま渡り、JSONなら受ける（DOC-14 §2.2）。
- 05 §1の「content encodingは初期identity限定…未知形式はreject」と、upstreamの呼出し（ADR-060 §4、G1-03b）のidentityだけの規則に合っていない。

- **案A（提案、採用）: identityだけ。**
  - 要求に`Accept-Encoding: identity`を足す。
  - 答えの`Content-Encoding`は、ないか`identity`だけを受ける。他は本文を読まずに`cancel`し、失敗にする。
  - outcomeに`encoding`を足す（`JwksOutcome`・`JWKS_OUTCOMES`・指標`identity_jwks{outcome}`）。
  - 求めに従うIdPでは何も変わらない。`Accept-Encoding`を無視するIdPでは、鍵の取得が`encoding`で失敗し続け、既存の鍵が`maxStaleMs`を過ぎると`unavailable`になる。
- **案B: identityを求め、既知の圧縮も受ける。**
  - 要求に`Accept-Encoding: identity`を足す。
  - 答えの`Content-Encoding`は、なし・`identity`・`gzip`・`x-gzip`・`deflate`（1つだけ）を受け、展開した後のbytesを今までどおり数える。他（`br`・`zstd`・2重・知らない値）は`encoding`で失敗にする。
  - 求めに従わないIdPでも動き続ける。規則は、upstreamの呼出しと2つになる。
- **案C: 変えない。**
  - 05 §1との差と、知らない`Content-Encoding`を受けることを、Security invariantsの残余に書く。

## RV-07で改めたこと（DOC-17 R-10、R-13の`jwks.ts`、2026-12-20）

独立レビューのP2の直し（[RV-07の記録](../measurements/RV-07-jose-keys.md)）。

- §5の「鍵の検査」のRSAの2048 bit以上は、`n`の最初の1のbitから数える（実効のbit長）。前はdecodeしたbyte数×8で数え、先頭に0のoctetを足した弱い鍵を2048 bit以上として使える鍵に残した。先頭の0を拒む案は採らなかった（先頭に0を1つ足して書き出すライブラリの鍵を1つ含むJWKS全体が使えなくなる）。弱い鍵は今までどおり「使わない鍵」として外れる。
- §5のJWKSの取得で、本文の各読取りを締切と競わせ（締切なら`timeout`）、読取りを4096回までに限る（超えれば`too_large`）。注入したfetchの本文がsignalを聞かなくても、また空のchunkを返し続けても、取得は締切か回数で終わる。
- 公開の型、export、outcomeの集合は変えていない。

## Alternatives

- **joseの`createRemoteJWKSet`をそのまま使う:** 実装は最も少ない。ただし、bytesの上限・Content-Typeの検査・既存の鍵の利用期限を持たず、時計を外から渡せない（記録§4）。05 §1の要求を満たさない。
- **`createRemoteJWKSet`に`[customFetch]`で上限つきの取得を渡す:** bytesの上限とContent-Typeは入れられる。既存の鍵の利用期限と時計は残る。キャッシュの振る舞いがjoseの版に依存する。
- **Honoのパッケージ（G1-02）の中に置く:** パッケージは1つ減る。ただし、Honoを使わないホストが検証を使えない。joseとHonoの見直しが結び付く。
- **独自のJWT実装:** 02で非採用。
- **tokenのclaimからtenant・roleを取る:** 05 §1が禁じる。IdPとホストの同期遅延の間、古い権限で通る。
- **issuerごとに別のrouteにし、tokenからprofileを選ばない:** 未検証の値を一切使わない。ただし、issuerの数だけrouteと設定が要る。§POに決めてほしいこと 3の案B。

## Security invariants

- **INV-01:** 鍵がない・取得の失敗・期限切れ・知らない鍵は、どれもallowにならない（`rejected`か`unavailable`）。
- **INV-14:** token・claimの値・`kid`・URL・joseのmessageを、結果・指標・監査に出さない。
- **INV-19（考え方）:** 検証のentryは時計を読まず、同じ入力・同じ鍵・同じ時刻なら同じ結果になる。
- **S04:** 固定のprofile、固定の鍵の取得先、ホストの現在の所属（§3）。
- **S19:** 依存はjoseの正確な版だけ（ADR-019）。

## Compatibility

新しいパッケージで、既存のパッケージ・契約は変えない。DOC-14（案A）で、`JwksOutcome`と`JWKS_OUTCOMES`に`encoding`が加わった（閉じた和が広がる。G1-01eで実装。パッケージは`private`の0.0.0で、まだ公開していない）。また、`Content-Encoding`を付けて答えるIdP（`Accept-Encoding: identity`を無視するもの）からは、鍵を取れなくなる。G1-01dの`verify`の3つ目の引数は省略でき、2つの引数で呼ぶホストはそのまま動く（消費者の型検査で確かめた）。11の公開契約には、identityの型がない。このパッケージの型は、G1-01bで`package:check`の対象にした（消費者の型検査、neutral platformの束）。

## Verification evidence

- G1-01a: joseの依存調査と、検証・JWKSの取得の振る舞いの調査（[記録](../measurements/G1-01a-jose-dependency.md)）。joseはまだ導入していない。
- G1-01b（G01）: `@accesskit/identity-jose`の検証の`.`（`compileTokenProfiles`・`createKeySet`・`verifyAccessToken`）。jose 6.2.19を導入（lockfileの差分はjoseの1件、`pnpm audit`で既知の脆弱性なし）。合成の鍵とtokenで試験19件（4つのalg、各`reason`、ID tokenの形、issuerが2つ、`alg`の混同（`HS256`に公開鍵）、`alg: none`、性質試験2件）。欠陥注入18/18を検出。束はneutral platformでgzip 9,107 B（joseだけ）（[記録](../measurements/G1-01b-jose-verify.md)）。
  - 具体化したこと: `crit`の拒否、ヘッダーの`alg`と`kid`の検査、`algorithm`の理由、結果の`profileId`、鍵の検査（RSAは2048〜8192 bitで指数65537だけ）を検証の`.`に置いたこと。
- G1-01c（G02）: `@accesskit/identity-jose/jwks`（`createJwksVerifier`）。実loopback HTTP（`node:http`）で試験13件を行った。
  - 試験した点: 最初の取得とキャッシュ、取得を起こさないtoken、同時の取得を1つにまとめること、更新・ローテーション・cooldown、更新の失敗と`maxStaleMs`、各outcome（redirectには従わない）、上限ちょうどの64 KiB、締切、接続の拒否、profileごとのURL、`observe`、設定。
  - 欠陥注入は16/16を検出した（等価1件）。束はneutral platformでgzip 9,372 B（[記録](../measurements/G1-01c-jwks.md)）。
- G1-01d（DOC-09のH-2の1と3）: `verify(token, now, signal?)`、Bearerからsignalを渡すこと、`bodyOf`の後始末。試験4件（`jwks.test` 3件、実loopback HTTPの`bearer.test` 1件）。
  - 試験した点: abortした呼び手だけが`unavailable`になり、同じ取得を待つ他の呼び手は鍵を受けること。abort済みの呼び手が取得を始めないこと。途中でやめた本文がcancelされ手放されること。Gatewayで締切に503が返り、同時数の枠がすぐ戻ること。
  - 欠陥注入は9/9を検出した（等価1件）。束はneutral platformでgzip 9,554 B（[記録](../measurements/G1-01d-verify-signal.md)）。
- G1-01e（DOC-14の案A）: JWKSの要求に`Accept-Encoding: identity`、答えは`Content-Encoding`がないか`identity`だけ（他は本文を読まずに`encoding`）。実loopback HTTPと注入したfetchで試験1件（gzip・x-gzip・deflate・br・2重・`identity, gzip`・compress・知らない名前・空の値の拒否、identityの受入れ、求めに従うserver、本文をpullせずにcancel）。欠陥注入は7/7を検出した。束はneutral platformでgzip 9,596 B（[記録](../measurements/G1-01e-jwks-identity.md)）。

## Rollback

パッケージは参照ホストに組み込む前なので、外せば戻る。joseを差し替えるときは、`.`のentryの中の検証の1関数を差し替える。

## POに決めてほしいこと

2026-12-17のPO決定（DOC-07）: 提案どおりacceptedにした。1〜4はすべて提案どおり（3は案A）。

2026-12-18のPO決定（DOC-14）: 5は案A（identityだけ）にした。

1. **置き場所:** 新しいパッケージ`@accesskit/identity-jose`（検証の`.`と、取得とキャッシュの`./jwks`）にするか（§1）。
2. **ID tokenとの区別:** profileに`tokenType`を必須にし、`typ: at+jwt`（RFC 9068）かclaimの値のどちらかを選ばせるか（§2）。`at+jwt`を出さないIdPもあるため、claimでの区別を残す案である。
3. **issuerが複数のとき:**
   - 案A（提案。PO決定）: 未検証の`iss`で、固定の一覧からprofileを1つ選び、そのprofileだけで検証する。
   - 案B: routeごとにprofileを1つに固定し、tokenからは選ばない。
4. **鍵の更新に失敗したときの期限:** 既定`maxStaleMs` 1時間・上限24時間にするか（§5）。短いほど失効は早く効くが、IdPの障害がAPIの停止（503）に早くつながる。
5. **JWKSの答えの`Content-Encoding`（DOC-14、改め案(a)）:** 案A（identityだけ。提案）・案B（identityを求め、gzip・x-gzip・deflateも受ける）・案C（変えない）のどれにするか。
