# DOC-14 | ADR-058の改め案（JWKSの答えの`Content-Encoding`）

- 実施日: 2026-12-18 JST
- ブランチ: `doc/14-jwks-encoding`（main `cee0fc4`の上）
- 位置付け: G1-03aの調査§6で気づいた差（JWKSの取得は`Content-Encoding`を見ない）を、ADR-058の改め案にする。G1-03bで作ったupstreamの呼出し（ADR-060 §4）は、identityだけを受ける
- 成果: [ADR-058](../adr/ADR-058-jose-identity-adapter.md)の「改め案（DOC-14、2026-12-18 PO決定）」。POは(a)を案A（identityだけ）に決めた（§3）。ADR-058の§5の表とCompatibilityの文を、決定に合わせて改めた
- しなかったこと: コード・契約は変えていない（実装はG1-01e）。ADR-058のDOC-07の1〜4は変えていない。実際のIdPには接続していない（外部への接続はPOの指示が要る）
- 環境: Node v26.13.0 / darwin-arm64（同梱のundici 8.12.2）

## 1. 問題

- 05 §1: 「gzipなどcontent encodingは初期identity限定（upstreamクライアントの自動展開も実際のbytes上限に含める）、未知形式はreject」。
- ADR-058 §5の表には、encodingの行がない。`@accesskit/identity-jose/jwks`（G1-01c）の要求は`Accept`だけを送り、答えの`Content-Encoding`を見ない。
- G1-03b（`@accesskit/gateway/upstream`）は、`Accept-Encoding: identity`を送り、identity以外を本文を読む前に拒否する。外へ出る2つのクライアントで、規則が揃っていない。

## 2. 調べたこと

loopbackの`node:http`のserverに、Node v26.13.0のglobalの`fetch`と、今の`createJwksVerifier`（`packages/identity-jose/dist`）で呼んだ。鍵とtokenは、`node:crypto`で作った合成のもの（ES256、`typ: at+jwt`）である。probeは§5に載せた（scratchの場所で実行し、コミットしていない）。

### 2.1 今のJWKSの取得

| serverの答え | 送った`Accept-Encoding` | 結果 |
|---|---|---|
| identity | `gzip, deflate`（fetchの既定） | `verified`、outcome `ok` |
| いつもgzip | 同上 | `verified`、outcome `ok`（fetchが展開した） |
| 求められたときだけgzip | 同上 | gzipで答え、`verified` |
| gzipの爆弾（64 MiBの空白、圧縮後65,251 B） | 同上 | `unavailable`、outcome `too_large`、1 ms、rssの増加0.3 MiB |

- JWKSの要求は`Accept-Encoding`を固定していないので、fetchの既定の`gzip, deflate`を送る。求めに応じてgzipで答えるのは、正しいIdPの振る舞いである。
- 大きさの上限（64 KiB）は、fetchが展開した後のbytesで数えるので、爆弾でも守られる（G1-01cの設計どおり）。

### 2.2 fetchが展開するもの

serverが`Content-Encoding`を付けて答えたとき、fetchが返した本文:

| `Content-Encoding` | fetchの扱い |
|---|---|
| `gzip`・`x-gzip`・`deflate`・`br`・`zstd` | 展開した。ヘッダーは残る |
| `gzip, gzip`（2重） | 2回展開した |
| `compress`・`foo`（知らない値） | **展開せず、bytesをそのまま渡した** |

- 今のJWKSは、知らない`Content-Encoding`の答えも、そのbytesがJSONなら受ける。05 §1の「未知形式はreject」に合わない。
- `Accept-Encoding: identity`を送っても、serverがそれを無視してgzipで答えれば、fetchは展開する（G1-03a §3と同じ）。求めに従うserverは、identityで答えた。

### 2.3 読まずにいる間の展開

gzipの爆弾の答えのヘッダーだけを受け、本文を500 ms読まずにいたときのrssの増加（新しいprocessで、小さい答えで一度温めてから）:

| 答え | rssの増加 | `arrayBuffers` |
|---|---|---|
| 小さいidentity（11 B） | 0.1 MiB | 0.4 MiB |
| 爆弾 64 MiB（圧縮後65,251 B） | 14.4〜14.5 MiB | 0.4 MiB |
| 爆弾 256 MiB（圧縮後260,935 B） | 15.7 MiB | 0.8 MiB |

fetchは、読む前にも少し先まで展開するが、その量は爆弾の大きさに比例しなかった（約15 MiBで止まる）。JWKSの取得は、profileごとに同時1回で、`cooldownMs`の間隔を空けるので、同時に増えるのはprofileの数までである。

## 3. 案と決定

ADR-058の「改め案（DOC-14）」に書いた。2026-12-18、POは案Aに決めた（ADR-058「POに決めてほしいこと」5）。要点:

- **案A（推す、採用）: identityだけ。** `Accept-Encoding: identity`を送り、`Content-Encoding`がないか`identity`の答えだけを受ける。他は本文を読まずに失敗にし、outcomeに`encoding`を足す。upstreamの呼出し（ADR-060 §4）と同じ規則で、05 §1の文どおり。
- **案B: identityを求め、既知の圧縮も受ける。** `Accept-Encoding: identity`を送る。求めに従わないIdPがgzip・x-gzip・deflateで答えたときは、今までどおり展開した後のbytesを数えて受ける。他（br・zstd・2重・知らない値）は`encoding`で拒否する。
- **案C: 変えない。** 05 §1との差を、ADR-058の残余に書く。知らない`Content-Encoding`も受け続ける。

案Aを推す理由:

- 05 §1の文に合い、外へ出る2つのクライアントの規則が1つになる。
- 求めに従うIdPには、何も変わらない（identityで答える。§2.2）。`Accept-Encoding`を無視するのは、HTTPの意味（RFC 9110 §12.5.3）に反するserverである。
- そのようなIdPでは、鍵の取得が`encoding`で失敗し続ける。既存の鍵は`maxStaleMs`（既定1時間）まで使え、指標`identity_jwks{outcome="encoding"}`で原因が分かる。案Bに切り替える余地は残る。

案Aの懸念: 実際のIdP（とその前のCDN）が`Accept-Encoding: identity`に従うかは、確かめていない。案Bは、その場合にも動き続ける代わりに、規則が2つになる。

## 4. 決定の後の作業

- G1-01e: `@accesskit/identity-jose/jwks`に、`Accept-Encoding: identity`と`Content-Encoding`の検査を足す。`JwksOutcome`と`JWKS_OUTCOMES`に`encoding`を足す（閉じた和が広がる。パッケージは`private`の0.0.0で、まだ公開していない）。試験（gzip・知らない値・identity・爆弾）と欠陥注入。ADR-058 §5の表とG1-01cの記録への参照を改める。
- 残余: `Accept-Encoding: identity`を無視するIdPからは、鍵を取れなくなる（既存の鍵は`maxStaleMs`まで使える）。実際のIdPが従うかは、配置の前に、そのIdPで確かめる。

## 5. 実行したコマンド

```bash
node probe.mjs <repo>          # §2.1 と、Accept-Encoding: identity を求めたときの答え
node enc.mjs                   # §2.2
node --expose-gc ahead.mjs small
node --expose-gc ahead.mjs bomb 64
node --expose-gc ahead.mjs bomb 256   # §2.3（small と bomb 64 は2回ずつ）
```

- `probe.mjs`: `compileTokenProfiles`（`allowLoopbackHttp: true`）と`createJwksVerifier`で、identity・いつもgzip・求められたときだけgzip・爆弾のserverに`verify`する。outcome、時間、送られた`Accept-Encoding`、rssの増加を表示する。続けて、`Accept-Encoding: identity`を足したfetchで、求めに従うserverと従わないserverの`Content-Encoding`を表示する。
- `enc.mjs`: serverが§2.2の各`Content-Encoding`で答え、fetchが返した本文が元のJSONと同じかと、ヘッダーが残るかを表示する（`compress`・`foo`は、圧縮していないbytesにその名前を付けた）。
- `ahead.mjs`: 小さい答えで一度fetchを温め、`global.gc()`の後のrssを基準に、答えのヘッダーだけを受けて500 ms待ったときのrssと`arrayBuffers`を表示する。
