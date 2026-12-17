# G1-01d | 鍵の取得の待ちを要求のsignalで止める・JWKSの本文の後始末

- 実施日: 2026-12-18 JST
- ブランチ: `g1/01d-verify-signal`（main `e033088`の上）
- 位置付け: 外部レビューの指摘H-2の1と3（[DOC-09](DOC-09-external-review.md) §3・§4.2）。G1-02dの前に置くdeltaの2つ目である。H-2の2（Gatewayの締切のtimer）はG1-02eで扱う。
- 関係: ADR-058 §5（JWKSの取得とキャッシュ）、ADR-059 §4・§7（同時数、Bearer）、05 §1、12 INV-01
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、jose 6.2.19、hono 4.13.23

## 1. 問題

- **Bearerの待ちが要求の締切で止まらない（H-2の1）:**
  - `createBearerAuthenticator`は、`verify`にsignalを渡さなかった。`JwksVerifier.verify(token, now)`も、signalを受けなかった。
  - JWKSの取得が遅いと、要求は締切で503になる。ところが、`authenticate`は取得の締切（既定5秒）まで終わらない。
  - Gatewayは、ホストの関数が終わるまで同時数の枠を持つ（G1-02c）。そのため、503を返した後も枠が戻らなかった。
- **本文の読取りがreaderを手放さない（H-2の3）:**
  - `bodyOf`は、読取りが例外で抜けたとき、readerのlockを外さなかった。
  - そのため、`fetchKeySet`の`catch`での`res.body.cancel()`は、lockされたstreamに対して失敗していた（失敗は握りつぶされる）。上限を超えたときも、cancelはしたがlockは残った。

## 2. 変更範囲

| ファイル | 内容 |
|---|---|
| `packages/identity-jose/src/jwks.ts` | `verify(token, now, signal?)`。`bodyOf`の後始末と、bytesでないchunkの検査 |
| `packages/gateway/src/bearer.ts` | `verify`に要求のsignalを渡す。`BearerOptions.verify`の型に3つ目の引数 |
| `packages/identity-jose/test/jwks.test.mjs` | 試験3件と、`signal`の型の検査（§4） |
| `packages/gateway/test/bearer.test.mjs` | 実loopback HTTPの試験1件と、signalを渡すことの検査（§4） |
| `test/consumer/identity-jose.ts`・`gateway.ts`・`app.mjs` | 消費者の型検査と実行（§6） |
| `scripts/faults/G1-01d.mjs`（新規） | 欠陥注入の一覧（§5） |
| `scripts/faults/G1-01c.mjs` | #5の置換の元の文を、新しい`bodyOf`に合わせた（欠陥の中身は同じ） |
| `test/scripts/fault-injection.test.mjs` | 一覧の名前に`G1-01d`を足した |
| `docs/adr/ADR-058-jose-identity-adapter.md`・`docs/adr/README.md` | §5に「G1-01dで足したこと」、Compatibility、Verification evidence |

## 3. 実装

### 3.1 `verify(token, now, signal?)`

- signalが止めるのは、その呼び手の鍵の取得の待ちだけである。abortすると、その呼び手は`{ status: 'unavailable', profileId }`を受ける。
- 取得そのものは止めない。取得は今までどおり要求の間で共有し（同時に1回）、取得自身の締切（`timeoutMs`）まで続く。同じ取得を待つ他の呼び手は、鍵を受け取る。成功すれば、キャッシュにも入る。
- 取得を始める前にabort済みの呼び手は、取得を始めない。cooldownも使わないので、次の呼び手はすぐ取得できる。
- 待ちを終えた（abortした）呼び手は、取得の結果を見ない。鍵が古いが使える場合も、知らない`kid`の場合も、`unavailable`を受ける。その要求はすでに締切を過ぎているので、Gatewayの答えは503で変わらない。
- 新しい鍵で済む検証（待ちがない）と、鍵を求める前に失敗するtokenは、signalに関わらず今までと同じ結果になる。
- signalを渡さなければ、今までと同じに動く。AbortSignalでない値は`TypeError`。
- 待ちとsignalの競争は小さな関数（`waitUnlessAborted`）で行い、待ちが終わればabortのlistenerを外す。

### 3.2 `bodyOf`

- 読取りの全体を`try`で囲んだ。途中でやめるとき（上限・締切・ネットワーク・bytesでないchunk）は、readerをcancelしてから例外を投げる。`finally`で必ずreaderを手放す（`packages/gateway/src/body.ts`と同じ形）。
- bytes（`Uint8Array`）でないchunkは`network`にする。
  - ホストが渡すfetchは、何を返してもよい。以前は文字列のchunkで`byteLength`が`undefined`になり、合計が`NaN`になって、上限の比較をすり抜けていた。
  - `globalThis.fetch`の本文は常にbytesなので、ふつうのホストでは振る舞いは変わらない。

### 3.3 Bearer

- `createBearerAuthenticator`は、受けた要求のsignalを`verify`の3つ目の引数に渡す。
- `BearerOptions.verify`の型は`(token, now, signal) => Promise<VerifyResult>`になった。2つの引数で書いた`verify`も、そのまま型検査に通る。
- `verify`の後の`signal.aborted`の検査は残した（signalを見ないverifierのため）。

## 4. 試験

### 4.1 `packages/identity-jose/test/jwks.test.mjs`（13件 → 16件）

| 試験 | 確かめたこと |
|---|---|
| 呼び手のsignalは、その呼び手の待ちだけを終える | 答えを止めたJWKSで3人が同じ取得を待つ。1人をabortすると、その呼び手はすぐ（100 ms未満）`unavailable`。答えを返すと、signalのない呼び手とabortしなかった呼び手は`verified`。requestは1回、`observe`は`ok`の1回。abortしなかった呼び手のlistenerは外れている。新しい鍵があれば、abort済みのsignalでも`verified` |
| abort済みの呼び手は取得を始めない | `fetch`の呼出しは0回（serverへの到着ではなく、呼出しで数える。§5の#2）。次の呼び手がすぐ取得して`verified`。形の不正なtokenは`rejected` |
| 途中でやめた本文はcancelされ、readerは手放される | 注入したfetchの`ReadableStream`で、上限超え（`too_large`）・bytesでないchunk（`network`）・本文の途中の締切（`timeout`）。どれも`res.body.locked`は偽。前の2つはstreamの`cancel`が1回呼ばれる（締切ではstreamがerrorになるので、cancelは呼ばれない） |
| 設定と呼出しの`TypeError`（既存に追加） | `signal`に`{}`・`null`・`'abort'`・`{ aborted: true }` |

### 4.2 `packages/gateway/test/bearer.test.mjs`（6件 → 7件）

| 試験 | 確かめたこと |
|---|---|
| 締切を過ぎた鍵の待ちは503、枠はすぐ戻る、取得は続く（新規） | 実loopback HTTP（`@hono/node-server`）。答えないIdP、`deadlineMs` 200、`maxConcurrent` 1。tokenつきの要求は約200 msで503（`unavailable`）。続けて送ったtokenのない要求は401（枠が戻っていなければ503）。JWKSの取得のsignalはabortされていない |
| 正しいtokenがrouteに届く（既存に追加） | `verify`がAbortSignalを受けること |

## 5. 欠陥注入（`node scripts/fault-injection.mjs G1-01d --allow-dirty --json <file>`）

段は、build（`tsc -b packages/identity-jose packages/gateway`）→ `jwks.test` → `bearer.test`。baselineはpassした。等価でない9件のすべてを検出した。等価が1件ある。

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | `verify`がsignalを無視する | 検出（`jwks.test` 1） |
| 2 | abort済みの呼び手も取得を始める | 検出（`jwks.test` 1） |
| 3 | 待ちの終わりにlistenerを外さない | 検出（`jwks.test` 1） |
| 4 | 最初の呼び手のsignalで共有の取得を止める | 検出（`jwks.test` 1） |
| 5 | signalの型を検査しない | 検出（`jwks.test` 1） |
| 6 | `bodyOf`がreaderを手放さない | 検出（`jwks.test` 1） |
| 7 | `bodyOf`が例外でcancelしない | **等価**。readerを手放した後、`fetchKeySet`の`catch`が同じstreamをcancelする（以前は、lockのためにこのcancelが失敗していた） |
| 8 | `bodyOf`も`fetchKeySet`もcancelしない | 検出（`jwks.test` 1） |
| 9 | bytesでないchunkを数える | 検出（`jwks.test` 1） |
| 10 | Bearerが`verify`にsignalを渡さない | 検出（`bearer.test` 2） |

試験を書いた後に見直した点が2つある。

- **#2を最初は見逃した。** 最初の試験は、serverに届いたrequestの数を数えていた。abort済みの呼び手が始めた取得は、数えた時点ではまだserverに届いていなかった。`fetch`の呼出しを数えるように直し、検出した。
- **G1-01cの#5（読んだbytesの上限を外す）で、試験が終わらなかった。** §4.1の上限超えの試験は、最初は終わりのないstreamを使っていた。上限を外すと読み続け、試験のプロセスのメモリが増え続けた。そのプロセスを止めて（runnerは次の欠陥へ進み、ファイルを戻した）、streamを有限（16 KiB × 8）に直した。上限がなければ`bad_json`で終わり、検出される。直した後に、G1-01cとG1-01dの一覧を通して実行し直した（§7）。

## 6. 配布（`pnpm run package:check`）

| 検査 | 結果 |
|---|---|
| tarball | `@accesskit/identity-jose`: 10ファイル、13,058 B（G1-01cで12,363 B）。`@accesskit/gateway`: 12ファイル、13,620 B（G1-02cで13,508 B） |
| 消費者の型検査 | ok。`verify`の3つ目の引数にAbortSignalを渡せる。文字列は型エラー（`@ts-expect-error`）。G1-02cの書き方（signalのない`verify`）の`createBearerAuthenticator`も通る |
| 消費者の実行（`app.mjs`） | 鍵がキャッシュにあれば、abort済みのsignalでも`verified`で、取得は増えない。Bearerの`verify`はsignalを渡す |
| 束（neutral platform） | `createJwksVerifier`の束は27,211 B、gzip 9,554 B（G1-01cで9,372 B）。`createGateway`の束は31,608 B、gzip 12,403 B（変わらず） |

## 7. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `node --test packages/identity-jose/test/jwks.test.mjs` | 16/16 pass |
| `node --test packages/gateway/test/bearer.test.mjs` | 7/7 pass |
| `node scripts/fault-injection.mjs G1-01d --allow-dirty --json <file>` | 9/9検出、等価1、baseline pass（19秒） |
| `node scripts/fault-injection.mjs G1-01c --allow-dirty --json <file>` | 16/16検出、等価1、baseline pass（26秒。§5の直しの後） |
| `node scripts/fault-injection.mjs G1-02c --allow-dirty --json <file>` | 22/22検出、baseline pass（67秒） |
| `pnpm test` | 633/633 pass（629件と、新しい4件）。boundaries ok |
| `pnpm run package:check` | exit 0（§6） |
| `pnpm audit` | No known vulnerabilities found |
| `git diff --check` | 問題なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | 29件OK |

`pnpm test`は、最初の実行で1件失敗した。欠陥注入の一覧の名前を並べた試験（`test/scripts/fault-injection.test.mjs`）が、新しい`G1-01d`を知らなかった。一覧に足して、633/633になった。

## 8. ADR-058から変えたこと

ADR-058の決定（PO決定1〜4）は変えていない。§5に「G1-01dで足したこと」を書き足し、Compatibilityに互換の一文を足した。

- 公開APIへの追加は、`verify`の省略できる3つ目の引数と、`BearerOptions.verify`の型の3つ目の引数だけである。DOC-09 §4のとおり、POの決定は要らない（互換を保つ追加）。PRで確かめてもらう。
- `bodyOf`のbytesでないchunkの検査は、ホストが渡すfetchへの守りである。`globalThis.fetch`では振る舞いは変わらない。

## 9. 安全上の残余リスク

- **取得はabortの後も続く:**
  - 呼び手がいなくなっても、取得は自身の締切（既定5秒）まで続く。他の要求と共有しているので、止めない。
  - 同時の取得はprofileごとに1つなので、残る取得の数はprofileの数までである。
- **abort済みの呼び手は取得を始めない:**
  - 締切を過ぎた要求ばかりが来ると、鍵がないprofileの取得は始まらない。ただし、締切の前の要求が来れば、その要求が始める。
- **Gatewayの締切のtimerはまだ残る（H-2の2）:**
  - 要求ごとの`AbortSignal.timeout`は、処理が終わっても発火まで残る。G1-02eで扱う。
- **signalを見ない`verify`:**
  - ホストが自分で書いた`verify`がsignalを見なければ、以前と同じく、その待ちの間は枠が戻らない。`verify`の後の`signal.aborted`の検査は残してある。

## 10. 次

DOC-09 §4の順で、次はDOC-10（ADR-059の改め案。POの決定が要る）。
