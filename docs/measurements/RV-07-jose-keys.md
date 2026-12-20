# RV-07 | RSAの鍵を実効のbit長で数え、JWKSの本文の読取りを回数と締切で限る（DOC-17 R-10、R-13の`jwks.ts`）

- 実施日: 2026-12-20 JST
- ブランチ: `fix/rv-07-jose-keys`（main `3da6245`の上）
- 位置付け: [DOC-17](DOC-17-review-findings.md) §5.1の決定の、P2の直しの4つめ（R-10と、R-13のうち`jwks.ts`）。P2なので、レビュアーの再確認は頼まない（DOC-16 §4.1の4）
- 関係: ADR-058 §5（JWKSの取得と、その「鍵の検査」）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3

## 1. 問題

独立レビュー（[報告](../review/v0.1-independent-review-report.md)）のR-10とR-13の一部。DOC-17 §3.1で確かめた。

- **R-10:** `@accesskit/identity-jose`の`createKeySet`は、RSAの`n`をbase64urlのbyte数×8で数え、先頭の0のoctetを除かなかった。1024 bitの鍵の`n`に0のoctetを128個前に足すと、2048 bitとして使える鍵に残った。署名の検証はjoseが拒むので偽造には至らないが、弱い鍵だけのJWKSが、既存の鍵を置き換え得た（取得は成功し、使える鍵がなくなる）。
- **R-13の`jwks.ts`:** `bodyOf`は、読取りの回数に上限がなく、`reader.read()`を締切と競わせていなかった。Nodeのfetchは締切で本文を止めるが、ホストが注入したfetchの本文がsignalを聞かなければ、取得が終わらなかった。空のchunkはbyteを足さないので、byteの上限だけでは本文が終わらなかった。
- R-13の残り（`check-boundaries`の`Date()`、timerの検査、欠陥注入とSBOMのCI、licenseの集合）は、DOC-17の決定どおりCI-03で扱う。

## 2. 変更範囲

| ファイル | 中身 |
|---|---|
| `packages/identity-jose/src/keys.ts` | `uintBits`: base64urlの符号なし整数のbit長を、最初の1のbitから数える（先頭の0のoctetと、最後の文字の端数のbitは数えない）。RSAの`n`はこれで2048〜8192 bitを確かめる |
| `packages/identity-jose/src/jwks.ts` | `readWithin`: 各`reader.read()`を締切のsignalと競わせる（締切なら`timeout`）。`bodyOf`は読取りを4096回までに限る（超えれば`too_large`）。どちらで止めても、今までどおりstreamをcancelし、readerを放す |
| `packages/identity-jose/test/verify.test.mjs`、`jwks.test.mjs` | 試験（§4） |
| `scripts/faults/RV-07.mjs`（新規）、`scripts/faults/G1-01e.mjs`、`test/scripts/fault-injection.test.mjs` | 欠陥注入（§5）。G1-01eの1項目は新しい呼出しの形に合わせた（欠陥は同じ） |
| `docs/adr/ADR-058-jose-identity-adapter.md`、`docs/adr/README.md` | ADR-058の「RV-07で改めたこと」、058の行の証跡 |

契約、公開の型と公開のexport（`package:check`のconsumerが一覧を確かめる）、outcomeの集合は変えていない。読取りの回数の上限（4096）はexportしない。

## 3. 実装

**RSAの`n`（R-10）**

- DOC-17は「先頭の0を拒むか、実効のbit長で数える」とした。後者にした。
  - RFC 7518のBase64urlUIntは最小のoctet数で書くことを求めるが、先頭に0のoctetを1つ足して書き出すライブラリがある（RFC 7518 §6.3.1.1の注記）。拒めば（`malformed`）、そのような鍵を1つ含むJWKS全体が使えなくなる。
  - 実効のbit長で数えれば、弱い鍵は今までどおり「使わない鍵」として外れ、先頭に0を足した2048 bitの鍵は使える（試験でjoseの検証も通る）。
- 数え方: 最初の0でない文字の、最上位の1のbitの位置から、decodeしたbyte数×8までを数える。最後の文字の端数のbit（byteにならない分）は数えない。全部0なら0 bit。

**JWKSの本文（R-13）**

- 締切（`AbortSignal.timeout(timeoutMs)`）は、今までどおり1回の取得の全体にかかる。各読取りがそれと競うので、本文がsignalを聞かなくても、締切で`timeout`になる。締切の後に読取りが失敗しても、その失敗は捨てる。
- 空のchunkを返し続ける本文は、4096回の読取りで`too_large`になる。既定の`maxBytes`（64 KiB）なら平均16 byte、上限（1 MiB）でも平均256 byteのchunkまで読める。

## 4. 試験

| 試験 | 確かめること |
|---|---|
| 「RV-07 (DOC-17 R-10): an RSA modulus is counted from its first non-zero bit…」 | 1024 bitに0を128 octet・600 octet、2040 bitに0を1 octet足した鍵は外れる（それだけなら`no_usable_key`）。2047 bitの`n`（256 octet、最上位のbitが0）は、そのまま・0を1つ・2つ足しても外れる。2048 bitの鍵に0を1 octet足したものは使え、署名の検証が通る。全部0の`n`は鍵にならない。2048 bitの鍵はそのまま、4096 bitの鍵は0を600 octet足しても使える |
| 「RV-07 (DOC-17 R-13): a body read is bounded by a count of reads (4096) and by the deadline…」 | 空のchunkを返し続ける本文は`too_large`。最初のchunkの後に答えず、signalも聞かない本文は、締切（200 ms）で`timeout`（150 ms以上、2秒未満）。どちらもreaderを放し、streamを1度cancelする |

- `pnpm test`は758件（RV-06の756件に2件を足した）。
- `pnpm run test:postgres`は流していない（このdeltaはPostgreSQLの経路に触れない）。

## 5. 欠陥注入

`node scripts/fault-injection.mjs <ID> --allow-dirty --json <file>`。各一覧のbaselineはpassした。

| 一覧 | 結果 |
|---|---|
| RV-07（新規、6件。段: build、jose.test） | 6/6を検出 |
| G1-01b・G1-01c・G1-01d・G1-01e（G1-01eの1項目を合わせた） | 18/18、16/16（同値1件）、9/9（同値1件）、7/7を検出 |

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | byte数×8で数える（直す前） | 検出 |
| 2 | 端数のbitも数える | 検出 |
| 3 | 先頭の0の文字だけを除く（文字単位で数える） | 検出 |
| 4 | chunkの数を限らない（直す前） | 検出 |
| 5 | 読取りを締切と競わせない（直す前） | 検出 |
| 6 | 締切の失敗をnetworkにする | 検出 |

- 最初の実行では2と3を見逃した（4/6）。試験の鍵が2048 bitちょうどか、それより十分に短いものだけで、数bitの誤りが境を越えなかった。2047 bitの`n`の試験を足し、一覧全体を流し直して6/6になった。
- その後、読取りの回数の上限をexportしていたため`package:check`（公開のexportの一覧）が落ちた。exportをやめて、`pnpm test`・`package:check`・RV-07を流し直した。G1-01の4つの一覧は、exportをやめる前に流した（その変更は、どの項目の対象の行にも触れない）。

## 6. 確かめたこと

| コマンド | 結果 |
|---|---|
| `pnpm test` | 758/758 pass |
| `pnpm run package:check` | pass |
| 欠陥注入 RV-07・G1-01b〜e | §5 |
| `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256` | 29件OK |
| `git diff --check` | 問題なし |

## 7. 安全上の残余リスク

- 弱い鍵だけのJWKSは、今も取得としては`bad_key`（使える鍵がない）になり、`maxStaleMs`の間は前の鍵を使い、その後はprofileが使えなくなる（ADR-058 §5）。弱い鍵が既存の鍵を「置き換える」ことはなくなったが、IdPのJWKSを書き換えられる者は、可用性を落とせる。
- 締切は1回の取得の全体で、本文の読取りが締切で止まっても、注入したfetchの内部（接続など）を止めるのはそのfetchである。
- 2048 bitに満たない実効の長さの鍵（2047 bitなど）は外れる。実際の鍵の生成は指定の長さちょうどを作るので、影響はないと見ている。

## 8. 次

- RV-08（R-11）。
