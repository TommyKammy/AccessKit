# G1-01e | JWKSの取得はidentityだけ（`Accept-Encoding: identity`と`Content-Encoding`の検査）

- 実施日: 2026-12-19 JST
- ブランチ: `g1/01e-jwks-identity`（main `f3eae41`の上）
- 位置付け: ADR-058の改め（DOC-14、2026-12-18 PO決定で案A）の実装
- 受入（このdeltaの範囲）: G02（IdPの鍵の取得）のうち、05 §1の「content encodingは初期identity限定…未知形式はreject」
- 関係: ADR-058 §5と「改め案（DOC-14）」、[DOC-14の記録](DOC-14-jwks-encoding.md)、ADR-060 §4（upstreamの呼出しの同じ規則、G1-03b）、G1-01c（JWKSの取得）、G1-01d（本文の後始末）
- 環境: Node v26.13.0 / darwin-arm64（同梱のundici 8.12.2）、pnpm 12.23.0、TypeScript 6.0.3、jose 6.2.19

## 1. 問題

`@accesskit/identity-jose/jwks`（G1-01c）の要求は`Accept`だけを送り、答えの`Content-Encoding`を見なかった（DOC-14 §2）。

- fetchの既定の`Accept-Encoding: gzip, deflate`が送られ、gzipの答えをfetchが展開して受けた。
- fetchが知らない`Content-Encoding`（`compress`・`foo`など）の本文は、展開されずにそのまま渡り、JSONなら受けた。

DOC-14で、POは案A（identityだけ。upstreamの呼出しと同じ規則）に決めた。

## 2. 変更範囲

| ファイル | 中身 |
|---|---|
| `packages/identity-jose/src/jwks.ts` | 要求に`Accept-Encoding: identity`。答えの`Content-Encoding`は、ないか`identity`だけを受け、他は本文を読まずに`encoding`。`JwksOutcome`・`JWKS_OUTCOMES`に`encoding`。冒頭の説明 |
| `packages/identity-jose/package.json` | description |
| `packages/identity-jose/test/jwks.test.mjs` | 試験1件（§4） |
| `test/consumer/app.mjs`、`test/consumer/identity-jose.ts` | 要求の`accept-encoding`、`JWKS_OUTCOMES`の値、`encoding`の型 |
| `scripts/faults/G1-01e.mjs`（新規）、`scripts/faults/G1-01c.mjs`、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（§5）。G1-01cの1件は置換の元の文を新しい要求に合わせた |
| `docs/adr/ADR-058-jose-identity-adapter.md`、`docs/adr/README.md` | §5の表・Compatibility・Verification evidence、058の行の証跡 |

## 3. 実装

- **要求:** `{ accept: 'application/jwk-set+json, application/json', 'accept-encoding': 'identity' }`。他のヘッダーは送らない（G1-01cと同じ）。
- **答え:** statusが200でなければ`bad_status`（今までどおり）。次に`Content-Encoding`を見る。ヘッダーがないか、前後の空白を除いて大文字小文字を区別せず`identity`のときだけ受ける。他（`gzip`・`x-gzip`・`deflate`・`br`・`zstd`・`gzip, gzip`・`identity, gzip`・空の値・知らない名前）は、本文を読まずに`cancel`し、outcomeは`encoding`、検証の結果は`unavailable`。その後にContent-Type（`bad_type`）、宣言のContent-Length、本文（今までどおり）。
- 順と判定は、upstreamの呼出し（`packages/gateway/src/upstream.ts`の`identityEncoding`。ADR-060 §4）と同じである。
- **outcome:** `JWKS_OUTCOMES`は`ok`・`timeout`・`too_large`・`bad_status`・`encoding`・`bad_type`・`bad_json`・`bad_key`・`network`（`encoding`はupstreamの`UNAVAILABLE_REASONS`と同じ位置、`bad_status`の次）。閉じた和が広がるが、パッケージは`private`の0.0.0で、まだ公開していない。
- **鍵のキャッシュ:** `encoding`の失敗は、他の失敗と同じに扱う。既存の鍵は`maxStaleMs`まで使え、取り直しは`cooldownMs`の間隔を空ける（G1-01c）。

## 4. 試験（`packages/identity-jose/test/jwks.test.mjs`、1件。ファイルは17件）

実loopback HTTP（`node:http`）と、本文を見るための注入したfetchで確かめた。鍵とtokenは合成のもの（ES256、`typ: at+jwt`）。

- **拒否（`encoding`）:** `gzip`・`x-gzip`・`deflate`・`br`（`node:zlib`で圧縮した本文）、`gzip, gzip`（2重）、`identity, gzip`、`compress`と知らない名前（圧縮していないJSON。fetchがそのまま渡す）、空の値。どれも`unavailable`で、`observe`は`encoding`の1件。要求の`accept-encoding`は`identity`。
- **受ける:** `Content-Encoding`なし、`identity`、` Identity `。
- **求めに従うserver:** `Accept-Encoding`にgzipがあるときだけgzipで答えるserverは、identityで答え、鍵を受ける。
- **本文を読まない:** 注入したfetchの`gzip`の答えで、本文のstreamは1度もpullされず（`highWaterMark: 0`）、1回`cancel`され、readerは手放されている。要求のヘッダーは`accept`と`accept-encoding: identity`だけ。

前の実装（`Content-Encoding`を見ない）では、gzipなどの答えをfetchが展開して受け、`compress`と知らない名前の答えもJSONとして受けるので、この試験は落ちる。

## 5. 欠陥注入

### 5.1 G1-01e（`node scripts/fault-injection.mjs G1-01e --allow-dirty --json <file>`）

baselineはpassした（build・jwks.test）。7件すべてを検出した（同値なし）。

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | Accept-Encodingを送らない | 検出（jwks.test） |
| 2 | Content-Encodingを検査しない | 検出（jwks.test） |
| 3 | fetchが展開する圧縮を受ける | 検出（jwks.test） |
| 4 | 知らないContent-Encodingを受ける | 検出（jwks.test） |
| 5 | identityの大文字と空白を受けない | 検出（jwks.test） |
| 6 | 本文を読んでからencodingを検査する | 検出（jwks.test） |
| 7 | encodingの失敗をbad_typeとして観測する | 検出（jwks.test） |

### 5.2 前のdeltaの一覧

- **G1-01c:** 「redirectに従う」の置換の元の文を、`accept-encoding`を足した要求に合わせた。16/16を検出、同値の1件は検出されなかった（G1-01cの記録と同じ）。
- **G1-01d:** 9/9を検出、同値の1件は検出されなかった（G1-01dの記録と同じ）。

## 6. その他の検証

| コマンド | 結果 |
|---|---|
| `pnpm test` | 732/732 pass（typecheck、生成物の検査、`check:boundaries`、欠陥注入の一覧の試験を含む。G1-03dの後は731） |
| `pnpm package:check` | exit 0、failuresなし |
| tarball | `@accesskit/identity-jose`: 10ファイル、13,292 B |
| 束（neutral platform） | `.`は26,277 B（gzip 9,107 B、module 16）、`./jwks`は27,385 B（gzip 9,596 B、module 17。G1-01dで9,554 B） |
| 消費者 | `test/consumer/app.mjs`: 要求の`accept-encoding`が`identity`、`JWKS_OUTCOMES`の値。`test/consumer/identity-jose.ts`の型検査: `'encoding'`は`JwksOutcome` |
| `pnpm audit` | No known vulnerabilities found |
| `git diff --check` | 問題なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | 29件OK |

PostgreSQLの試験（`pnpm run test:postgres`）は実行していない。このdeltaは、PostgreSQLを使う部品を変えていない。実際のIdPには接続していない（外部への接続はPOの指示が要る）。

## 7. 依存差分

なし。

## 8. 安全上の残余リスク

- **`Accept-Encoding: identity`を無視するIdP:** そのIdP（とその前のCDN）からは鍵を取れなくなる。既存の鍵は`maxStaleMs`（既定1時間）まで使え、その後は`unavailable`（503）。原因はoutcome `encoding`で分かる。実際のIdPが従うかは、配置の前にそのIdPで確かめる（DOC-14 §4）。
- **fetchの先読み:** `Content-Encoding`の検査は本文を読む前だが、fetchはヘッダーを返す前後に少し先まで展開することがある（DOC-14 §2.3で約15 MiBで止まった）。取得はprofileごとに同時1回で、`cooldownMs`の間隔を空ける。
- **名前解決とネットワークの出口:** 配置の要件のまま（05 §1）。

## 9. 次

- G1-03e: G1のGateの報告（G01〜G06）とSBOMの作り直し。
