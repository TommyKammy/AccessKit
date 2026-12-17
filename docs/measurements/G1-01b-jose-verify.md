# G1-01b | joseによる検証の本体（`@accesskit/identity-jose`の`.`、受入G01）

- 実施日: 2026-12-17 JST
- ブランチ: `g1/01b-jose-verify`（main `1d75784`の上）
- 位置付け: G1-01の2つ目。ADR-058（accepted、DOC-07）の§1〜§4と、§5の「鍵の検査」を実装した。JWKSの取得とキャッシュ（`./jwks`、受入G02）はG1-01cで作る
- 受入: G01（署名・iss・aud・exp・用途が不正なtokenを拒否する）
- 関係: ADR-058、ADR-019、ADR-002、05 §1、06 S04・S19、12 INV-01・INV-14・INV-19
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、jose 6.2.19、fast-check 4.10.3

## 1. 変更範囲

| ファイル | 内容 |
|---|---|
| `packages/identity-jose/`（新規） | `package.json`（依存は`jose` 6.2.19だけ、private）、`tsconfig.json`（lib `es2023`・`dom`） |
| `packages/identity-jose/src/profile.ts` | token profileの検査と作成（`compileTokenProfiles`）。§3.1 |
| `packages/identity-jose/src/keys.ts` | JWKSの文書からprofileの鍵の集合を作る（`createKeySet`）。§3.2 |
| `packages/identity-jose/src/index.ts` | 検証（`verifyAccessToken`）と公開API。§3.3 |
| `packages/identity-jose/test/verify.test.mjs`（新規） | 試験19件（§4） |
| `scripts/faults/G1-01b.mjs`（新規） | 欠陥注入18件（§5）。`test/scripts/fault-injection.test.mjs`に登録 |
| `scripts/check-boundaries.mjs` | `identity-jose`の規則（pure、許す依存は`jose`、lib `dom`） |
| `scripts/package-check.mjs`、`test/consumer/app.mjs`、`test/consumer/identity-jose.ts`（新規）、`test/consumer/tsconfig.plan-kysely.json` | 配布の検査（§6） |
| `tsconfig.json` | project referenceに`packages/identity-jose` |
| `pnpm-lock.yaml` | `jose@6.2.19`の1件 |
| `docs/adr/ADR-058-jose-identity-adapter.md`、`docs/adr/README.md` | 具体化したこと（§8）と証跡 |

参照ホストへの組込みはしていない（ADR-058 §7: Honoのroute、G1-02と一緒）。

## 2. 依存の導入（ADR-019）

| 項目 | 結果 |
|---|---|
| 版 | `jose` 6.2.19（公開2026-11-30、17日。G1-01a §1）。正確な版で`dependencies`に置いた |
| 14日ルール | `pnpm install --ignore-scripts`で「Lockfile passes supply-chain policies (65/65 entries)」 |
| lockfileの差分 | `jose@6.2.19`の1件（integrityつき）。他の依存は変わらない |
| license | MIT（`pnpm licenses list --prod --filter @accesskit/identity-jose`） |
| advisory | `pnpm audit`: No known vulnerabilities found |
| SBOM | `pnpm sbom --sbom-format cyclonedx --filter @accesskit/identity-jose --prod`で、CycloneDX 1.7、component 1（`jose@6.2.19`、MIT）。ファイルはコミットしていない |
| 保守者 | 1人（G1-01a §2）。joseの型はパッケージの外に出さない（公開APIの型はAccessKitの型だけ） |

## 3. 実装

### 3.1 token profile（`compileTokenProfiles(definitions, { allowLoopbackHttp? })`）

ADR-058 §2のとおり。`compileDlpProfile`と同じく、例外を投げずに`{ status: 'error', code: 'INVALID_PROFILE', path }`を返す。

- profileは1〜16個。`id`は`/^[a-z0-9][a-z0-9._-]{0,63}$/`。`id`とissuerは、それぞれ重複しない（ADR-058 決定3、案A）。
- issuer・audienceは、制御文字のない1〜2,048文字で、完全一致で比べる。audienceは1〜16個で重複しない。
- `algorithms`は`RS256`・`PS256`・`ES256`・`EdDSA`の部分集合で、空ではなく重複しない（`HS*`・`none`は書けない）。
- `tokenType`は`{ typ: 'at+jwt' }`か`{ claim, equals }`のどちらか1つ（ADR-058 決定2）。claimの名前に、検証が自分で見るclaim（`iss`・`sub`・`aud`・`exp`・`nbf`・`iat`・`jti`）は使えない。
- `clockToleranceSeconds`は0〜60の整数で、既定0。`maxTokenAgeSeconds`は1〜86,400の整数。
- `jwks.url`は`https:`だけ。user・password・fragmentは不可で、正規化した形と同じ文字列であること。`allowLoopbackHttp: true`のときだけ、loopback（127.0.0.1、[::1]、localhost）の`http:`を許す（G1-01cの試験のため）。
- 知らない項目、accessorのproperty、plain objectでない値は拒否する。

### 3.2 鍵の集合（`createKeySet(jwks, profile)`）

ADR-058 §5の「鍵の検査」を、検証の`.`（pure）に置いた。G1-01cの取得と、鍵を固定するホストが同じ検査を使える。joseに渡すのは、使える鍵の公開の成分だけの写し（`kty`・`kid`・`n`・`e`・`crv`・`x`・`y`、あれば`alg`）である。

| 扱い | 条件 |
|---|---|
| 集合ごと拒否（`invalid`） | JWKSの形でない（`malformed`）、鍵が32個より多い（`too_many_keys`）、`kid`がない・重複する（`kid`）、秘密の成分`d`・`p`・`q`・`dp`・`dq`・`qi`・`oth`・`k`がある（`private_key`）、使える種類の鍵の成分の形が違う（`malformed`） |
| 使わない（集合からは外す） | 他の`kty`・曲線、RSAで2048 bit未満か8192 bit超、指数が65537でない、`use`が`sig`でない、`key_ops`に`verify`がない、`alg`がprofileにない・鍵の種類に合わない |
| 使える鍵が残らない | `invalid`（`no_usable_key`） |

### 3.3 検証（`verifyAccessToken(token, { profiles, keys, now })`）

ADR-058 §2の順に検査する（§8の具体化を含む）。

1. tokenは8,192文字以下で、base64urlの3つの部分。違えば、decodeせずに`malformed`。
2. ヘッダーとpayloadをdecodeする（未検証）。JSONのobjectでなければ`malformed`。
3. ヘッダーに`jku`・`x5u`・`jwk`・`x5c`・`crit`があれば`forbidden_header`。
4. 未検証の`iss`で、profileを1つ選ぶ。文字列でない・一致しないときは`unknown_issuer`。
5. ヘッダーの`alg`がprofileの`algorithms`にない（`none`・`HS256`を含む）ときは`algorithm`。
6. `kid`がない・空のときは`unknown_key`。
7. profileの鍵の集合がないときは`unavailable`。
8. joseの`jwtVerify`で検証する。渡すもの:
   - `algorithms`・`issuer`・`audience`
   - `requiredClaims`: `iss`・`aud`・`exp`・`sub`
   - `clockTolerance`・`currentDate`（ホストの時刻）
   - あれば`typ`と`maxTokenAge`

   joseのエラーは、型で`reason`に変える。

   | joseのエラー | reason |
   |---|---|
   | `JWTExpired` | `expired` |
   | `JWTClaimValidationFailed` | `nbf`なら`not_yet_valid`、`typ`なら`token_type`、他は`claims` |
   | `JWSSignatureVerificationFailed` | `signature` |
   | `JOSEAlgNotAllowed` | `algorithm` |
   | `JWKSNoMatchingKey`・`JWKSMultipleMatchingKeys`・`JWKInvalid`・`JWKSInvalid` | `unknown_key` |
   | その他 | `malformed`（allowにはならない） |
9. `tokenType`が`claim`のときは、claimの値が`equals`と完全一致すること。違えば`token_type`。
10. `sub`は1〜256文字の文字列。違えば`claims`。
11. 結果は`{ status: 'verified', profileId, issuer, subject }`。

呼び出しの誤りは`TypeError`にする（tokenのせいでは投げない）。
- `profiles`が`compileTokenProfiles`で作ったものでない
- `now`が有効な`Date`でない
- 鍵の集合が`createKeySet`のものでないか、他のprofileのもの

## 4. 試験（`packages/identity-jose/test/verify.test.mjs`、19件）

鍵とtokenは、試験の中で作る。
- 鍵: joseの`generateKeyPair`か、Nodeの`generateKeyPairSync`で作る。
- token: joseの`CompactSign`か、Web Cryptoで署名する。
- 時刻は`2026-12-17T00:00:00Z`に固定した。

**profileと鍵の集合**

| 試験 | 確かめること |
|---|---|
| profiles（2件） | 既定値とfreeze。拒否30例とそのpath（`HS256`・`none`、`tokenType`の不正、`http:`・user・fragment・大文字のscheme、issuer・IDの重複、知らない項目、accessorなど）。`allowLoopbackHttp`はloopbackだけ |
| key sets | 使える鍵だけが残る（他の種類、1024 bitのRSA、`enc`、他のalg、`sign`だけの鍵を外す）。拒否15例（秘密の成分、joseで書き出した秘密鍵のJWK、`kid`の欠落・重複、33個、成分の形など） |

**検証の結果**

| 試験 | 確かめること |
|---|---|
| verified | 4つのalgのそれぞれで、roles・tenant・scope・emailを含むtokenから、profile・issuer・subjectだけが出る。`aud`が配列でもよい |
| 時刻はホストのもの | 2001年に期限が切れたtokenが、`now`を2001年にすれば通る（時計を読まない）。`now`が`Date`でない・NaNなら`TypeError` |
| malformed | 型・部分の数・空白・空の部分・JSONでない・配列のheaderやpayload・8,192文字を超えるtoken |
| forbidden_header | `jku`・`x5u`・`jwk`（攻撃者の公開鍵を埋め込む）・`x5c`・`crit`（知らない拡張・`b64`）。どれも攻撃者の鍵で署名した |
| unknown_issuer | 他のissuer、末尾の`/`、大文字、欠落、数値、配列 |
| algorithm | `HS256`に公開鍵（SPKI PEM）を秘密として使う混同、`alg: none`、`alg`の欠落。RS256だけのprofileでは、ES256・PS256は`algorithm`になり、RS256は通る |
| unknown_key | `kid`の欠落・空、知らない`kid`、他の種類の鍵の`kid` |
| signature | payloadを変えたtoken、他の鍵で同じ`kid`を名乗るtoken |
| claims | `aud`の不一致・空・欠落、`exp`の欠落・文字列、`sub`の欠落・空・数値・257文字（256文字は通る） |
| expired・not_yet_valid | 次の境界を確かめる。<br>・`exp`=今は期限切れ<br>・`nbf`=今は通る<br>・許容差30秒: `exp`=今−29は通り、今−30は期限切れ。`nbf`=今+30は通り、+31は不可<br>・最大の経過600秒: 超えると期限切れ、`iat`がなければ`claims` |
| token_type | ID tokenの形（`nonce`・`auth_time`、`typ`が`JWT`・なし・`application/jwt`・`id+jwt`）は拒否する。`application/at+jwt`は通る（RFC 9068）。claimで区別するprofileでは、`token_use`が`id`・欠落・配列・大文字違いなら拒否する |
| issuerが2つ（案A） | 次を確かめる。<br>・Bのtokenは、Bのprofileと鍵で通る<br>・Bの鍵ではAのtokenに署名できない（`unknown_key`・`signature`）<br>・Aのaudienceは、Bのものではない（`claims`）<br>・Aの鍵ではBのtokenに署名できない |
| unavailable・誤った呼び出し | 鍵の集合がなければ`unavailable`。作っていない`profiles`、偽の鍵の集合、他のprofileの鍵の集合は`TypeError` |
| 結果は閉じている | 結果にclaimの値・署名を含めない。項目は状態ごとに固定 |
| 性質（2件） | 正しいtoken（ES256）の任意の1文字を変えると通らない（300 run）。ただし、base64urlの最後の文字の使わないbitだけが変わり、decodeしたbytesが同じときを除く。<br>任意の他のclaim（最大6個、深さ2）を足しても、結果はsubjectだけ（100 run） |

## 5. 欠陥注入（`node scripts/fault-injection.mjs G1-01b --allow-dirty --json <file>`）

段は、build（`tsc -b packages/identity-jose`）→ `verify.test`。baselineはpassし、**18件すべてを検出した**（すべて`verify.test`で）。

| # | 欠陥 | 失敗した試験 |
|---|---|---|
| 1 | `exp`を必須にしない | 1 |
| 2 | algを絞らない（自前の検査とjoseの`algorithms`の両方を外す） | 1 |
| 3 | 鍵の取得先・`crit`のヘッダーを拒否しない | 1 |
| 4 | 未検証の`iss`を見ずに最初のprofileを使う | 2 |
| 5 | token全体の長さの上限を外す | 1 |
| 6 | `typ`をjoseに渡さない | 1 |
| 7 | 用途のclaimを照合しない | 1 |
| 8 | 検証の時刻をjoseに渡さない（joseが時計を読む） | 8 |
| 9 | 時刻の許容差をjoseに渡さない | 1 |
| 10 | subjectの長さを検査しない | 1 |
| 11 | 結果にtokenのclaimを含める | 4 |
| 12 | profileのissuerの重複を許す | 1 |
| 13 | profileに`HS256`を許す | 1 |
| 14 | JWKSのURLに`http:`を許す | 1 |
| 15 | 秘密の成分を持つ鍵を拒否しない | 1 |
| 16 | `kid`の重複を許す | 1 |
| 17 | 2048 bit未満のRSA鍵を使う | 1 |
| 18 | `use`が`sig`以外の鍵を使う | 1 |

algの検査は二重である（自前の検査とjoseの`algorithms`）。どちらか1つを外す欠陥は、もう1つが同じ答えを返すので検出できない。そのため、両方を外す欠陥を1件にした（#2）。

## 6. 配布（`pnpm run package:check`）

| 検査 | 結果 |
|---|---|
| tarball | `@accesskit/identity-jose`: 8ファイル、8,517 B。`dependencies`は`{ jose: 6.2.19 }`、peerなし、private |
| 消費者の実行（`app.mjs`） | 次を確かめた。<br>・公開APIの名前（13個）<br>・deep importを拒否する（`dist/keys.js`・`dist/profile.js`）<br>・Web Cryptoで作ったES256のtokenが`verified`になる |
| 消費者の型検査（`identity-jose.ts`、lib `dom`） | ok。`now`の省略と`HS256`は型エラー（`@ts-expect-error`） |
| 束（neutral platform） | `compileTokenProfiles`・`createKeySet`・`verifyAccessToken`の束は26,277 B、gzip 9,107 B。module 16で、取り込むのは`@accesskit/identity-jose`と`jose`だけ（MIT） |

## 7. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `pnpm install --ignore-scripts` | supply-chain policies 65/65、`jose@6.2.19`を追加 |
| `node --test packages/identity-jose/test/verify.test.mjs` | 19/19 pass |
| `node scripts/fault-injection.mjs G1-01b --allow-dirty --json <file>` | 18/18検出、baseline pass |
| `pnpm test` | 583/583 pass（564件と、新しい19件）。boundaries okで、`identity-jose`を含む |
| `pnpm run package:check` | exit 0（§6） |
| `pnpm audit` | No known vulnerabilities found |
| `pnpm licenses list --prod --filter @accesskit/identity-jose` | jose MIT |
| `pnpm sbom --sbom-format cyclonedx --filter @accesskit/identity-jose --prod` | CycloneDX 1.7、component 1 |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | 29件OK |

## 8. ADR-058から具体化したこと

ADR-058の決定は変えていない。実装で決めた細部を、ADR-058の§2・§3とVerification evidenceに書き足した。

- **`crit`を拒否する:** joseの既定は、認識しない`crit`だけを拒否する。AccessKitは拡張を何も認識しないので、`crit`があれば`forbidden_header`にする。
- **ヘッダーの`alg`と`kid`を、joseより前に検査する:** `kid`を必須にした。鍵の`kid`は重複しないので、選ばれる鍵は1つに決まる。joseの`JWKSMultipleMatchingKeys`の場合は起きない。
- **reasonに`algorithm`を足した:** profileにないalg（`none`・`HS256`を含む）を、署名の失敗と区別するため。
- **結果に`profileId`を足した:** `rejected`（profileを選ぶ前は`undefined`）と`unavailable`に入れた。指標に出すのはprofileの`id`と`reason`（ADR-058 §3）なので、その材料として入れた。
- **鍵の検査を検証の`.`に置いた:** `createKeySet`。RSAは2048〜8192 bitで、指数65537だけにした。

## 9. 安全上の残余リスク

- **JWKSの取得はまだない:** 鍵の取得・キャッシュ・ローテーション・知らない`kid`での取り直し・更新失敗の期限（受入G02）は、G1-01cで作る。それまでは、ホストが`createKeySet`に渡す鍵だけが使われる。
- **ホストの解決はまだない:** subjectからホストの主体への解決（disabled・所属・権限epoch）は、参照ホストへの組込み（G1-02）で試験する。このパッケージは、role・tenantを返さないことだけを保証する。
- **IdPの形への依存:** RSAの指数を65537だけにしたので、他の指数の鍵を出すIdPの鍵は使われない（拒否ではなく、使わないだけ）。`kid`のないtokenも拒否する。必要になったら、ADRで見直す。
- **単独の保守者:** joseの保守者は1人（G1-01a §5）。joseの型は外に出していないので、差し替えるのは`index.ts`の`jwtVerify`の呼出しと`keys.ts`の`createLocalJWKSet`である。

## 10. 次

G1-01c: JWKSの取得とキャッシュ（`./jwks`、受入G02）。実loopback HTTPで、redirect・締切・64 KiB・Content-Type・ローテーション・cooldown・`maxStaleMs`を確かめる。
