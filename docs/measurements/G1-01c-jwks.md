# G1-01c | JWKSの取得とキャッシュ（`@accesskit/identity-jose/jwks`、受入G02）

- 実施日: 2026-12-17 JST
- ブランチ: `g1/01c-jwks`（main `1dae06c`の上）
- 位置付け: G1-01の3つ目（最後）。ADR-058 §5（JWKSの取得とキャッシュはAccessKitが持つ）を実装した。検証の本体はG1-01b
- 受入: G02（JWKS URLを許可先に固定し、知らない鍵・期限切れの鍵を拒否する）
- 関係: ADR-058（決定4: `maxStaleMs`は既定1時間・上限24時間）、05 §1、06 S04、12 INV-01・INV-14
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、jose 6.2.19。HTTPはNodeの`node:http`（loopback）と`globalThis.fetch`

## 1. 変更範囲

| ファイル | 内容 |
|---|---|
| `packages/identity-jose/src/jwks.ts`（新規） | `createJwksVerifier`（§2） |
| `packages/identity-jose/package.json` | `exports`に`./jwks` |
| `packages/identity-jose/test/jwks.test.mjs`（新規） | 試験13件（§3） |
| `scripts/faults/G1-01c.mjs`（新規） | 欠陥注入17件（等価1件を含む。§4）。`test/scripts/fault-injection.test.mjs`に登録 |
| `scripts/check-boundaries.mjs` | `identity-jose`に`deadlineIn: ['jwks.ts']`（締切の`AbortSignal.timeout`だけ） |
| `scripts/package-check.mjs`、`test/consumer/app.mjs`、`test/consumer/identity-jose.ts` | 配布の検査（§5） |
| `docs/adr/ADR-058-jose-identity-adapter.md`、`docs/adr/README.md` | 具体化したこと（§7）と証跡 |

依存は変えていない（joseのまま）。参照ホストへの組込みはG1-02で行う。

## 2. 実装（`createJwksVerifier(options).verify(token, now)`）

**設定**

| 設定 | 既定 | 範囲（外は`TypeError`） |
|---|---|---|
| `profiles` | — | `compileTokenProfiles`で作ったもの |
| `fetch` | — | ホストが渡す（`globalThis.fetch`でよい） |
| `observe` | なし | `{ profileId, outcome }`を受け取る関数。例外は止める |
| `timeoutMs` | 5,000 | 100〜30,000 |
| `maxBytes` | 65,536 | 1,024〜1,048,576 |
| `refreshAfterMs` | 600,000（10分） | 1,000〜86,400,000 |
| `cooldownMs` | 30,000 | 0〜3,600,000 |
| `maxStaleMs` | 3,600,000（1時間） | 0〜86,400,000（24時間） |

**取得（1回の試み）**

1. 送るもの:
   - `GET`で、送り先はprofileの`jwks.url`だけ。
   - `redirect: 'manual'`。
   - `accept`ヘッダーだけを付ける。認証情報・cookieは送らない。
   - 締切は`AbortSignal.timeout(timeoutMs)`で、本文を読み終えるまでを含む。
2. 受け取った応答の検査（違えば、括弧の中の結果になる）:
   - statusは200だけ。redirectの3xxや204も失敗（`bad_status`）。
   - Content-Typeは`application/json`か`application/jwk-set+json`。パラメーターは`charset=utf-8`だけ（`bad_type`）。
   - 宣言された`Content-Length`が上限を超えれば、読む前に止める（`too_large`）。
   - 本文はstreamで読み、上限を超えたらreaderをcancelする（`too_large`）。
3. 本文の解釈:
   - fatalなUTF-8でdecodeし、`JSON.parse`で解釈する（`bad_json`）。
   - 鍵の検査は`createKeySet`（G1-01bの鍵の検査）（`bad_key`）。
4. 締切を過ぎたときは`timeout`、それ以外の失敗は`network`。本文は、最後まで読むかcancelする。

**キャッシュ（profileごと、ホストの時刻で）**

| 状態 | 時間 | 扱い |
|---|---|---|
| 新しい | 最後の成功から`refreshAfterMs`未満 | そのまま使う |
| 期限が来た | `refreshAfterMs`以上 | 次の検証の前に取り直す |
| 古い | 取り直しに失敗したとき | `refreshAfterMs + maxStaleMs`未満なら、最後の鍵を使う |
| 使えない | 上の期間も過ぎた | `unavailable`（成功するまで） |

- 知らない`kid`のときは、1回だけ取り直す。
- 取り直しの試みは、何が起こしたものでも、`cooldownMs`以上の間隔を空ける。同時の試みは1つにまとめる。
- ホストの時刻が戻ったときは、経過を0とみなす。

**検証の手順**

1. 新しい鍵だけで`verifyAccessToken`を呼ぶ。
2. その検証がprofileの鍵を求め、`unavailable`か`unknown_key`だったときだけ、取り直しを試みる（cooldown・1つにまとめる）。その後、使える鍵（古い期間を含む）で、もう一度検証する。
3. 鍵を求める前に失敗したtokenは、取得を起こさない（形・ヘッダー・issuer・alg・`kid`の欠落）。

## 3. 試験（`packages/identity-jose/test/jwks.test.mjs`、13件）

- サーバーは`node:http`を127.0.0.1に立てる。answerは試験が切り替え、requestを数えて記録する。
- fetchは`globalThis.fetch`。鍵とtokenは試験の中で作ったES256のもの。
- 時刻は`2026-12-17T00:00:00Z`からの経過として渡す。締切の試験だけは実時間を使う。

| 試験 | 確かめること |
|---|---|
| 最初の取得とキャッシュ | 最初の検証で1回取得する。その後50秒の間の50回は、requestなし。requestは`GET /jwks`で、`accept`だけを付け、`authorization`・`cookie`はない。`observe`は`ok`の1件 |
| 取得を起こさないtoken | 形の不正・他のissuer・`jku`・`HS256`・`kid`の欠落の5つで、requestは0 |
| 同時の取得 | 鍵がないときの20件の同時の検証で、requestは1 |
| 更新・ローテーション・cooldown | 次を確かめる。<br>・`refreshAfterMs`で取り直す<br>・IdPがk-1をk-2に替えると、k-2のtokenは知らない`kid`の取り直し1回で通る<br>・k-1のtokenは`unknown_key`になる<br>・cooldownの間は、知らない`kid`でも取り直さない<br>・cooldownの後に1回取り直す |
| 更新の失敗と`maxStaleMs` | IdPが500を返すようになったとき、次を確かめる。<br>・`refreshAfterMs`から`refreshAfterMs + maxStaleMs − 1`までは、最後の鍵で通る（cooldownの間は試みない）<br>・`refreshAfterMs + maxStaleMs`で`unavailable`<br>・IdPが直っても、cooldownの間は`unavailable`<br>・成功すれば、また通る<br>・`observe`は`ok, bad_status, bad_status, ok` |
| `maxStaleMs` 0 | 取り直しに失敗したら、すぐに`unavailable` |
| 不正な応答（15例） | すべて`unavailable`で、`observe`は1件ずつ。<br>・`bad_status`: 302で他のサーバーへ（そのサーバーのrequestは0）、500、204<br>・`bad_type`: `text/html`、`charset=iso-8859-1`、`application/javascript`、Content-Typeなし<br>・`too_large`: `Content-Length` 65,537、長さを宣言しない65,537 B<br>・`bad_json`: 途中で切れたJSON、文字列の中の不正なUTF-8（`0xff`）、空<br>・`bad_key`: 秘密鍵、空の`keys`、`kid`の重複 |
| 上限と受け付けるContent-Type | ちょうど65,536 B（長さの宣言あり・なし）、`application/jwk-set+json`、`charset=utf-8`、大文字と引用符の`charset` |
| 締切 | 応答しないサーバー、本文の途中で止まるサーバー。`timeoutMs` 200で、`timeout`になるまで150 ms以上2秒未満 |
| 接続の拒否 | 閉じたポートは`network` |
| profileごとのURL | Bのtokenは、BのURLだけを取得する。AのprofileでBの鍵を名乗るtokenは、AのURLを取得して`unknown_key`になる |
| `observe` | 受け取るのは`{ profileId, outcome }`だけ。`observe`が例外を投げても、検証は通る |
| 誤った設定・呼び出し | 範囲の外の設定10例は`TypeError`。境界の値（`maxStaleMs` 24時間、`cooldownMs` 0）は受け付ける。`now`が`Date`でなければ`TypeError` |

## 4. 欠陥注入（`node scripts/fault-injection.mjs G1-01c --allow-dirty --json <file>`）

段は、build（`tsc -b packages/identity-jose`）→ `jwks.test`。baselineはpassした。等価でない16件のすべてを検出した（すべて`jwks.test`で）。等価が1件ある。

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | redirectに従う | 検出（1） |
| 2 | 200以外も受け付ける（400未満） | 検出（1） |
| 3 | Content-Typeを検査しない | 検出（1） |
| 4 | charsetを検査しない | 検出（1） |
| 5 | 読んだbytesの上限を外す | 検出（1） |
| 6 | 宣言された`Content-Length`を検査しない | **等価**。読んだbytesの上限が、同じ応答を同じ`too_large`にする。宣言の検査は、読む前に止めるだけである |
| 7 | 締切を20倍にする | 検出（1） |
| 8 | 不正なUTF-8を置換文字にする | 検出（1） |
| 9 | 鍵の検査に通らない応答を成功として扱う | 検出（1） |
| 10 | cooldownを守らない | 検出（2） |
| 11 | 同時の取り直しをまとめない | 検出（1） |
| 12 | 成功の時刻を更新しない | 検出（8） |
| 13 | 更新の失敗の後に古い鍵を使わない | 検出（1） |
| 14 | 古い鍵を期限なしに使う | 検出（2） |
| 15 | 鍵を求める前に失敗したtokenでも取り直す | 検出（1） |
| 16 | `observe`の例外を止めない | 検出（1） |
| 17 | `maxStaleMs`の上限を48時間にする | 検出（1） |

試験を書いた後に見つけた欠陥が1件ある。最初の実装は、`kid`のないtokenでも取り直していた。G1-01bは、`kid`の欠落を`unknown_key`にする。そのため、知らない`kid`と区別できなかった。

そこで、検証がprofileの鍵を求めたときだけ取り直すようにした。「取得を起こさないtoken」の試験がこれを見つけ、#15がこれを守る。

## 5. 配布（`pnpm run package:check`）

| 検査 | 結果 |
|---|---|
| tarball | `@accesskit/identity-jose`: 10ファイル、12,363 B。entryは`index`と`jwks` |
| 消費者の実行（`app.mjs`） | 次を確かめた。<br>・`./jwks`の公開APIの名前（3個）<br>・deep import（`dist/jwks.js`）を拒否する<br>・消費者のfetch（1回だけ答える）で2回検証して、取得は1回。URLはprofileのもの、`redirect`は`manual` |
| 消費者の型検査（lib `dom`） | ok。`globalThis.fetch`は`JwksFetch`に代入できる。`now`の省略は型エラー |
| 束（neutral platform） | `createJwksVerifier`の束は26,655 B、gzip 9,372 B。module 17で、取り込むのは`@accesskit/identity-jose`と`jose`だけ（MIT）。検証だけの束は、前と同じgzip 9,107 B |

## 6. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `node --test packages/identity-jose/test/*.test.mjs` | 32/32 pass（verify 19、jwks 13） |
| `node scripts/fault-injection.mjs G1-01c --allow-dirty --json <file>` | 16/16検出、等価1、baseline pass |
| `node scripts/fault-injection.mjs G1-01b --allow-dirty --json <file>` | 18/18検出（`.`は変えていないが、念のため） |
| `pnpm test` | 596/596 pass（583件と、新しい13件）。boundaries ok |
| `pnpm run package:check` | exit 0（§5） |
| `pnpm audit` | No known vulnerabilities found |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | 29件OK |

## 7. ADR-058から具体化したこと

ADR-058の決定（PO決定4を含む）は変えていない。§5に書き足した。

- **`maxStaleMs`の起点:** ADR-058 §5は、「更新の失敗」の行では「最後の成功から`maxStaleMs`」と書いていた。一方、「鍵の失効」の行では「最長は`refreshAfterMs` + `maxStaleMs`」と書いていて、2つが合わなかった。
  - 実装は後者に合わせた。古い鍵を使える起点は、取り直しが必要になったとき（最後の成功から`refreshAfterMs`の後）である。PO決定4の「更新に失敗したとき、既存の鍵を使える期限」も、この読み方に合う。
  - 失敗の後の試みも、`cooldownMs`の間隔を空ける。
- **API:**
  - `createJwksVerifier`が`verify(token, now)`を返す。`fetch`はホストが渡す。
  - 指標は、`observe`に`{ profileId, outcome }`だけを渡す。ADR-018のMetricsPortには依存しない。指標の名前はホストが付ける。
- **取得を起こせるtoken:** 鍵を求める前に失敗したtokenは、取得を起こさない（§4の後半）。
- **応答の検査:** charsetは`utf-8`だけ。宣言された長さは、読む前に検査する。fatalなUTF-8で読む。
- **設定の範囲:** §2の表のとおり。

## 8. 試験で確かめた振る舞い（Node v26の`fetch`）

- `redirect: 'manual'`のとき、`fetch`は302をそのまま返した。`Location`の先へのrequestは0だった（§3）。
- `AbortSignal.timeout`は、応答のヘッダーを待つ間も、本文を読む間も、`fetch`とreaderを止めた。どちらも`signal.aborted`が真になった。

## 9. 安全上の残余リスク

- **出口の制御は配置の要件:**
  - DNSとネットワークの出口の許可リスト、loopback・metadata・private宛への誤接続の防止は、配置の要件である（05 §1）。
  - パッケージは、profileのURLの文字列をfetchに渡すだけで、名前解決の結果は検査しない。
  - redirectには従わないので、許可したURLから他の宛先へ移ることはない。
- **JSONの重複キー:**
  - 本文は`JSON.parse`で解釈するので、重複したキーは後の値になる。
  - JWKSの送り元は、固定したURLのIdPだけであり、攻撃者がtokenから応答を選ぶことはできない。
  - 05 §1の「重複キーは境界で拒否する」は、G1-02のHTTP入口（利用者からの入力）で扱う。
- **IdPの障害で止まる:**
  - IdPの障害が`refreshAfterMs + maxStaleMs`（既定で70分）を超えると、そのprofileのtokenはすべて`unavailable`（503）になる（PO決定4のトレードオフ）。
  - 最初の取得に失敗したときは、cooldown（既定30秒）の間`unavailable`が続く。
- **プロセスをまたぐ共有がない:**
  - キャッシュはプロセスの中だけにある。複数のプロセスは、それぞれ取得する。
  - 取得の回数は、プロセスごとに`cooldownMs`あたり1回までである。
- **時刻の誤り:**
  - 時刻はホストが渡す。ホストの時計が進みすぎると、取り直しが早く起こり、古い鍵の期限が早く切れる。
  - ホストの時計が戻ると、経過を0とみなすので、鍵を長く使う。

## 10. 次

G1-01（受入G01・G02）はこれで揃った。次は次の2つ。
- G1-02: Honoのrouteと上限つきのHTTP（G03・G05・G06）。
- G1-02と一緒に、参照ホストへのBearerの組込み（ADR-058 §7）。
