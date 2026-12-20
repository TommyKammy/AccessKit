# RV-03 再確認

## 1. 実行したこと（コマンドと結果）

対象は commit `6000f39`（親 `6e97c0e`、`git diff 6e97c0e 6000f39` は 14 ファイル、+805 / -33）。clone 内のファイルは変更しておらず、終了時に `git status --porcelain` が空で `HEAD` が `6000f39` のままであることを確認した。

| コマンド | 結果 |
|---|---|
| `git status && git log -n 5 --oneline && git diff --stat 6e97c0e 6000f39` | clean、`6000f39`（親 `6e97c0e`）、14 ファイル変更を確認 |
| `git diff --check 6e97c0e 6000f39` | 問題なし（exit 0） |
| `pnpm run typecheck && pnpm run check:generated && pnpm run check:boundaries` | すべて pass（`tsc -b`、契約型抽出・typetest、生成 validator 一致、13 パッケージ `boundaries ok`） |
| `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256` | **29 / 29 OK** |
| `node --test packages/dlp-secretlint/test/secretlint.test.mjs packages/dlp/test/*.test.mjs` | **38 / 38 pass**（`secretlint.test.mjs` 15 件 + `dlp/test` 23 件、fail 0） |
| `node --test "packages/*/test/**/*.test.mjs" "examples/*/test/**/*.test.mjs" "test/**/*.test.mjs"` | **750 / 750 pass**（fail 0、cancelled 0、skipped 0、todo 0、約 22 秒）※1 |
| `pnpm run eval:dlp \| diff -u docs/measurements/RV-03-dlp-eval.json -` および `node scripts/dlp-eval.mjs \| diff -u docs/measurements/RV-03-dlp-eval.json -` | `dlp-eval: ok`（exit 0）、標準出力 JSON が `docs/measurements/RV-03-dlp-eval.json` と完全一致（差分 0 行）。また `diff -u docs/measurements/D2-02d-dlp-eval.json docs/measurements/RV-03-dlp-eval.json` の差分が `secretlint@2+secretlint.14.1.0` → `secretlint@3+secretlint.14.1.0` の 1 行のみであることを確認 |
| 反例・境界・費用検証（インライン `node --input-type=module`、一時ファイル未作成） | R-03 再現と非ASCII接続文字列・basic 認証 29 ケースの対照実行、参照ホスト入出力 DLP profile（3 Detector）と旧版 `2+secretlint.14.1.0` 拒否、`portOf`・`scanner` の範囲和／異常系／abort 境界、サロゲートペア境界での `OFFSET_MISMATCH`、`enforceRead`/`enforceWrite` 結合、64 KiB 入力 7 種の 3 回計測を実行確認 |

※1 最初に sandbox 内で `pnpm test` を実行した際、参照ホストの loopback HTTP 試験が遮断されたため、検査系と切り分けて `node --test` のみ loopback 許可下で実行した（独立レビュー報告 §1・RV-02 再確認と同じ条件）。

---

## 2. R-03 の判定

**判定: 解消**

### 根拠

1. **R-03 の再現条件と非ASCII接続文字列での解消を確認（実行）:**
   - 独立レビュー報告の R-03 で使った 2 文字列（`postgres://admin:秘密pass123@db.example.com:5432/mydb`、`postgres://管理者:secretpass123@db.example.com:5432/mydb`）を含め、かな（ひらがな・カタカナ）・漢字・ハングル・アクセント付き文字（NFC・NFD）・半角カナ・サロゲートペア漢字（`𠮷`）をユーザー名またはパスワードに含む接続文字列（`postgres://`、`mysql://`、`mongodb://`、`mongodb+srv://`）と、日本語・ハングル・アクセント付き・半角カナ・全角英字の**直後（空白なし）**および直後日本語連結（`…/mydbです。…`）を組み合わせた 29 ケースで、生の `@secretlint/core` 14.1.0（同一 27 規則）と `secretlintDetector()`・`scanner`（`block`・`redact`）を対照実行した。
   - 生の `@secretlint/core` が検出した全ケースで、`secretlintDetector()` は生の報告範囲を漏れなく含み、scanner の `block` では `blocked (BLOCK_FINDING)`、`redact` では `redact` となり、redact 後の文字列にパスワードが残らないことを確認した。
   - 参照ホストの `examples/reference-host/config/ticket-input.dlp.json`・`ticket-output.dlp.json`（`email`・`phone`・`secretlint@3+secretlint.14.1.0` の 3 Detector とも必須）を通した場合も、入力・出力とも `blocked (BLOCK_FINDING)` となり、`secretlint` が 1 件以上検出することを確認した。
   - 生の Secretlint 自体が検出しない形（`redis://`、`amqp://`、および非ASCIIユーザー名・パスワードの `basicauth` URL 6 種）は生・adapter ともに 0 件であることも実行で確認した（RV-03 §8 の記述と一致）。

2. **既存修正（D2-02d）の維持と新規問題の有無を確認（コードと実行）:**
   - **D2-02d の維持:** `secretlint.test.mjs` の全 15 件が pass し、さらに同一本文内に「日本語直後の GitHub token」と「非ASCIIパスワードを含む接続文字列」が混在する入力でも、両方が検出・redact されることを確認した。ASCII 英字直後（`abc` + token）は引き続き検出しない。
   - **範囲の和・重なり・順序:** `packages/dlp-secretlint/src/port.ts:61-74` は `${r[0]}:${r[1]}` で同一 `[start, end)` を 1 件に畳み（単一 lint 内・2 lint 間の重複とも）、`(a, b) => a[0] - b[0] || a[1] - b[1]` で整列する。重なる範囲（例: `…/app` と `…/appです`）は両方報告され、`@accesskit/dlp` の `mergeRanges`（`packages/dlp/src/scan.ts:201-210`）で 1 範囲に併合される。`enforceRead` / `enforceWrite`（`draftRead` + `sealDraft`）を通しても正常に 1 範囲へ redact・seal され、パスワードは残らない。
   - **2 回 lint の誤り・例外・abort:** 1 回目（`text`）が不正結果（`LIBRARY_ERROR` / `UNEXPECTED_RULE` / `OFFSET_MISMATCH`）または throw なら 2 回目を呼ばずに即 `error`、2 回目（`copy`）が不正結果または throw なら 1 回目の結果を捨てて検出全体が `error`、2 回目の `copy` に対する範囲検査も `rangesOf(text, ...)` で原文 `text` に対して行われる（`𠮷` 分断を `OFFSET_MISMATCH` で拒否）。signal は 1 回目の前・1〜2 回目の間・2 回目の後で検査され、1〜2 回目の間の abort では 2 回目を呼ばず `timeout / ABORTED`、2 回目中の abort でも 1 回目の findings を捨てて `timeout / ABORTED`、scanner 経由では cancel→`aborted`・`TimeoutError`→`blocked (DETECTOR_FAILED)` となることを確認した。
   - **ASCII のみの本文・非英字非ASCIIのみの本文:** `copy === text` となる入力（ASCII のみ、または絵文字・全角句読点・全角数字のみで非ASCII `\p{L}` を含まない入力）は 1 回だけ lint される。
   - **64 KiB 入力の費用:** 手元の 3 回実測で、`a` 64 KiB は `3.84 / 0.47 / 0.37 ms`、漢字 64k 文字（UTF-8 192 KiB）は `3.47 / 2.68 / 2.71 ms`、日本語直後 GitHub token（1524 件）は `14.6 / 14.79 / 11.07 ms`、`postgres://管理者:秘密@` 繰返しは `2.07 / 1.61 / 1.56 ms`、非ASCII接続文字列の文（1129 件）は `9.49 / 8.59 / 7.98 ms`、日本語 64 KiB UTF-8 は `0.99 / 0.98 / 0.94 ms` であり、RV-03 §6 の数値と整合し、Detector 締切（2 秒）および `bench:dlp` 予算（64 KiB p99 20 ms / adversarial 200 ms）の内側に収まる。
   - **版 3 の固定と公開面:** `packages/dlp-secretlint/src/index.ts:36`（および生成 `.d.ts`）が `'3+secretlint.14.1.0'`、参照ホストの 2 profile（`ticket-input.dlp.json:8`・`ticket-output.dlp.json:8`）と `test/consumer/app.ts:254`（`` `3+secretlint.${string}` ``）が一致。旧版 `2+secretlint.14.1.0` を固定した profile は `createScanner` で `TypeError` となることを確認した。
   - **伏せすぎ:** `接続先はpostgres://...mydbです。これは長い日本語の文章で空白がありません。` のように URL 直後に空白なしで日本語文が続く場合、生の Secretlint と同じく後続の日本語文まで 1 範囲として伏せられる（`接続先は[REDACTED]`）。これは ADR-052 §8・RV-03 §8 に記載された想定どおりの安全側挙動である。

P0・P1・P2 の新規欠陥は見つからなかった。

---

## 3. 新しい指摘

P0〜P2 はなし。P3 を 3 件挙げる。

### M-01 | P3 | ADR・記録・コードコメントの誤参照および記述の不整合

- **場所:**
  - `docs/adr/ADR-052-secretlint-adapter.md:86`
  - `docs/measurements/RV-03-secretlint-non-ascii.md:6, 41, 85`
  - `packages/dlp-secretlint/src/port.ts:21-24`
  - `docs/adr/README.md:58`
- **内容:**
  1. **scanner の範囲併合の根拠 ADR 番号の誤り:** `ADR-052-secretlint-adapter.md:86`（`scannerがredactで併せる。ADR-050`）および `RV-03-secretlint-non-ascii.md:6`（`ADR-050（redactの範囲の併合）`）・`:41`（`redactではscannerが併せる（ADR-050）`）が `ADR-050` を参照している。scanner による重なる範囲の併合（`mergeRanges`）を定めているのは **`ADR-049`**（§3 の 4-6）であり、`ADR-050` は Enforcement への組込みと `sealDraft`（併合済みの非重複範囲のみを受け取り、重なる範囲は `INVALID_DETECTION` で拒否する側）である。
  2. **`D2-02d` §6 に関する誤記述:** `RV-03-secretlint-non-ascii.md:85` が「D2-02dの記録§6と同じく、`bench:dlp`ではなく、Detectorの`detect`を直接呼んだ」と書いているが、`docs/measurements/D2-02d-secretlint-japanese.md:97`（§6）は実際に **`pnpm run bench:dlp`** を実行した記録である。`bench:dlp` を使わず `detect` を直接 3 回呼んで計測したのは **`docs/measurements/D2-02b-secretlint-adapter.md` §3** である。
  3. **`port.ts` コメントの自己矛盾:** `packages/dlp-secretlint/src/port.ts:21-24` は、R-03 で誤った前提として指摘した旧文「`Replacing a letter by a space only removes that guard before a token; nothing else of the text changes.`」を残したまま、直後に「`It also breaks a token that has such a letter inside it (...), so the text itself is linted too (RV-03, DOC-17 R-03).`」と反対の事実を続けており、隣り合う 2 文が矛盾している。
  4. **`docs/adr/README.md` の 052 の行の食い違い:** RV-03 で `docs/adr/README.md:58` の証跡列に `RV-03（…版3…）` を追記したが、同じ行の `status` 列は `改訂2: 走査用の写し` のまま（`決定` 列も旧版 `1+secretlint.14.1.0`・`signalは呼出しの前後に確かめる` のまま。なお `決定` 列の旧版は R-14 #1 で既知）であり、同一行内で改訂 2 と版 3 が食い違っている。
- **根拠:** 該当ファイルおよび `docs/adr/ADR-049-dlp-detector-port-and-scanner.md`・`ADR-050-dlp-in-enforcement.md`・`docs/measurements/D2-02b-secretlint-adapter.md`・`D2-02d-secretlint-japanese.md` を照合して確認。
- **直し方の案:**
  - `ADR-052-secretlint-adapter.md:86` と `RV-03-secretlint-non-ascii.md:6, 41` の `ADR-050` を `ADR-049` に改める。
  - `RV-03-secretlint-non-ascii.md:85` を「D2-02bの記録§3と同じく…」に改める（または `bench:dlp` を実行して D2-02d §6 と揃える）。
  - `packages/dlp-secretlint/src/port.ts:21-24` の「`only removes that guard before a token; nothing else of the text changes.`」を削り、「非ASCII文字の空白化は token 前の境界を外すが、token 内の非ASCII文字も切るため本文も lint する」と一貫した記述にする。
  - `docs/adr/README.md:58` の `status` 列に改訂 3 を反映し、併せて `決定` 列も版 3 と現行仕様に揃える。

### M-02 | P3 | 残余リスク（RV-03 §8）に、接続文字列末尾のサロゲートペア分断（`OFFSET_MISMATCH`）と重なりによる finding 件数倍増が書かれていない

- **場所:**
  - `docs/measurements/RV-03-secretlint-non-ascii.md:108-114`
  - `docs/adr/ADR-052-secretlint-adapter.md:86`
- **内容:**
  1. **接続文字列末尾のサロゲートペア分断による `OFFSET_MISMATCH`:** 上流 `@secretlint/core` 14.1.0 の `database-connection-string` 規則は `/u` フラグなしの正規表現（`database` `{0,100}`、`host` `{1,100}`、`options` `{0,500}`）で UTF-16 単位の上限を切るため、URL の後に空白なしで非ASCII文字が続き、上限境界にサロゲートペア（例: `𠮷`）がまたがると、生の Secretlint がサロゲートペアの途中で終わる範囲を返す。RV-03 で原文 `text` も lint するようになったことで、D2-02d では空白 2 つに置換されて回避されていた `\p{L}` のサロゲートペア（`𠮷` 等）でもこの挙動が起きるようになった（絵文字 `😀` 等の非 `\p{L}` では D2-02d 以前から起きていた）。adapter は 04 §3・ADR-052 §4（S11）に従い正しく `{ status: 'error', code: 'OFFSET_MISMATCH' }` を返すため、必須 Detector では `blocked (DETECTOR_FAILED)` として fail closed に閉じる（漏えいしない）が、参照ホストでは `BLOCK_FINDING`（GET 404 / PATCH 400）ではなく `DETECTOR_FAILED`（**503**）になり、`redact` profile でも redact でなく block になる。また仮に `secretlint` を任意（`required: false`）にした profile では `skipped` となり `allow` で通過する。
  2. **重なる範囲の併存による finding 件数の増加:** `postgres://...appです` のように URL 直後に非ASCII文字が続く ASCII 接続文字列は、RV-03 では `copy` と `text` から異なる 2 範囲を両方返すため、1 件の秘密が `findingCount: 2`（`redactedRanges: 1`）として計上される。`DLP_LIMITS.findings`（512）に対して実質 257 件以上で `TOO_MANY_FINDINGS`（block、安全側）に達する。
- **再現（実行して確認）:**
  - 入力 `"postgres://admin:Zq8vT2mLx9@db.example.invalid:5432/app" + "あ".repeat(96) + "𠮷です"` に対し、生の `lintSource(text)` は `range: [0, 152]`（`0xd842` で終了し `𠮷` を分断）、`lintSource(lintCopyOf(text))` は `[0, 55]` を返した。`secretlintDetector()` は `{ status: 'error', code: 'OFFSET_MISMATCH' }`、scanner は `required: true` で `blocked (DETECTOR_FAILED)`、`required: false` で `allow (skipped: ['secretlint'])` となった。
  - 入力 `"接続先はpostgres://synthetic:Zq8vT2mLx9@db.example.invalid:5432/appです"` を `enforceRead`（`redact`）に通すと `findingCount: 2, redactedRanges: 1` となった。
- **直し方の案:**
  - `packages/dlp-secretlint/src/port.ts` のコード変更は不要（サロゲートペア分断を推測で補正せず `OFFSET_MISMATCH` で閉じるのは 04 §3・S11 に合致する）。
  - `docs/measurements/RV-03-secretlint-non-ascii.md` §8 に、(1) 上流 `database-connection-string` が上限境界でサロゲートペアを分断した範囲を返した場合は `OFFSET_MISMATCH`（必須なら `DETECTOR_FAILED` で block / 503、任意なら skip）になる点（§8 の「生の Secretlint が見つけるものは見つける」の例外条件）、および (2) 重なる 2 範囲が `findingCount` として 2 件に数えられ 512 上限（安全側の block）に早く達する点を追記する。

### M-03 | P3 | 試験と欠陥一覧における境界条件の小さな抜け

- **場所:**
  - `packages/dlp-secretlint/test/secretlint.test.mjs:137, 156, 170-201`
  - `scripts/faults/RV-03.mjs:21`
- **内容:**
  1. **2 回目 lint（`copy`）の範囲が `copy` でなく原文 `text` で検査される点の未検証:** `port.ts:70` は正しく `rangesOf(text, result, rules)` を呼んでいるが、`secretlint.test.mjs` の `every wrong answer` は `text = 'a😀b secret'`（非ASCII `\p{L}` なし → 1 回 lint のみ）、`RV-03: the port lints` は BMP の `'ab 値 cd ef'` かつ範囲外 `[0, 99]` のみで検証している。そのため、仮に `port.ts:70` を `rangesOf(linted, result, rules)` と書き誤り、2 回目の lint がサロゲートペア文字（例: `𠮷` → `'  '`）を分断する範囲 `[1, 2]` を返しても、現行の試験・欠陥一覧は検出しない。
  2. **2 回 lint 経路における 1 回目の異常・2 回目中の abort・`catch` の非対称:** `secretlint.test.mjs:188-200` は 2 回目 lint の誤答・throw と 1〜2 回目間の abort を検証しているが、2 回 lint 経路での「1 回目が誤答／throw した際に 2 回目を呼ばず `error` を返すこと」と「2 回目の lint 中の abort で 1 回目の findings を捨てて `timeout` にすること」は直接は試験していない（実装は同一ループ内のため動作自体は正しいことをインライン実行で確認済み）。また `scripts/faults/RV-03.mjs` には `catch { return ... }` を `continue` にする変異は含まれていない（2 回目 throw の試験自体は `secretlint.test.mjs:194-195` に存在する）。
  3. **非ASCII接続文字列が日本語文字の直後（空白なし）に続く配置の未試験:** `secretlint.test.mjs:137`（`[c, '接続先は ' + c + ' です', '接続先:\n' + c + '\n']`）と `:156`（`before` の候補）はいずれも直前に空白・改行を置いている。`接続先はpostgres://admin:秘密pass123@...` のように空白なしで続く配置も動作すること自体は実行で確認したが、試験の `before` に空白なしケースが含まれていない。
- **根拠:** `packages/dlp-secretlint/test/secretlint.test.mjs`、`packages/dlp-secretlint/src/port.ts`、`scripts/faults/RV-03.mjs` の精読およびインライン実行による確認。
- **直し方の案:**
  - `secretlint.test.mjs` に、(a) `'a𠮷b'` で 2 回目 lint が `[1, 2]` を返したとき `OFFSET_MISMATCH` になる試験、(b) 2 回 lint 経路で 1 回目誤答／throw 時に 2 回目を呼ばない試験と 2 回目中の abort で `timeout` になる試験、(c) `NON_ASCII_INSIDE` の試験・性質試験の `before` に空白なしの `'接続先は'` を追加する。必要に応じて `scripts/faults/RV-03.mjs` に `rangesOf(text, ...)` → `rangesOf(linted, ...)` と `catch` 握りつぶしの変異を加える。

---

## 4. 試験と欠陥注入が直しを縛っているか

`scripts/fault-injection.mjs` の実行は禁止されているため、`test/scripts/fault-injection.test.mjs`（750 件に含まれ pass：全 28 一覧の適用確認・記録存在確認）の結果と、各変異・試験アサーションの対応を静的に検証した。

### `scripts/faults/RV-03.mjs`（8 件）

| # | 欠陥 | 適用とビルド | 縛り方の評価 |
|---|---|---|---|
| 1 | 写しだけを lint する（直す前） | 成立・型エラーなし | **有効。** `D2-02d` 試験（`database` で `[want, want + 'です']` を期待）、`RV-03` 接続文字列試験、`RV-03 property`、`RV-03` port 試験の 4 件が確実に落ちる（記録 §5 の 4 件と一致）。 |
| 2 | 原文だけを lint する | 成立・型エラーなし | **有効。** `D2-02d` 試験、`D2-02d property`、`RV-03` 接続文字列試験（末尾の `値は${SECRETS.github}`）、`RV-03` port 試験の 4 件が確実に落ちる（記録 §5 の 4 件と一致）。 |
| 3 | 写しが原文と同じでも 2 回 lint する | 成立・型エラーなし | **有効。** `RV-03` port 試験の `'ab cd'` が 2 回目呼び出し（`undefined` → `LIBRARY_ERROR` および `linted` 長さ不一致）で確実に落ちる。 |
| 4 | 2 つの lint の間で signal を見ない | 成立・型エラーなし | **有効。** `port.ts:69` の `if (aborted(signal))` を削除する変異で、`RV-03` port 試験（`between` abort）と `the deadline` 試験（`during` abort）の 2 件が確実に落ちる（記録 §5 の 2 件と一致）。 |
| 5 | 片方の答えの誤りを飛ばす | 成立・型エラーなし | **有効。** `port.ts:71` の `return`→`continue` で、`RV-03` port 試験（2 回目誤答 3 種）と `every wrong answer` 試験の 2 件が確実に落ちる（記録 §5 の 2 件と一致）。※`catch` 側の握りつぶしは別変異なし（M-03）。 |
| 6 | 同じ範囲を 2 度報告する | 成立・型エラーなし | **有効。** `exact UTF-16 ranges`、`D2-02d` 試験、`RV-03` port 試験、`through the scanner`（`findingCount` 4 ≠ 2）の 4 件が確実に落ちる（記録 §5 の 4 件と一致）。 |
| 7 | 範囲を並べない | 成立・型エラーなし | **有効。** `RV-03` port 試験（`[6, 8], [0, 2], [3, 5]`）に加え、`D2-02d` 試験の `database`（1 回目の `text` が長い範囲 `…です`、2 回目の `copy` が短い範囲 `…/app` を返すため、`a[1] - b[1]` の第 2 キーによる整列まで縛っている）の 2 件が確実に落ちる（記録 §5 の 2 件と一致）。 |
| 8 | Detector の版を 3 に上げない | 成立・型エラーなし | **有効。** `entry` 試験と `scannerWith` を使う 4 試験の計 5 件が確実に落ちる（記録 §5 の 5 件と一致）。 |

### `scripts/faults/D2-02d.mjs` の改めた 2 件

1. **`写しを使わず本文をそのままlintする`（`D2-02d.mjs:22`）:**
   - 置換対象を `for (const linted of copy === text ? [text] : [text, copy]) {` → `for (const linted of [text]) {` に改めている。
   - **評価: 妥当。** RV-03 で原文も lint する構造に変わったため、「写しを lint しない」ことが D2-02d の元欠陥と同値であり、`secretlint.test.mjs`（4 件）および `eval:dlp`（`fixed` 群の日本語直後 token 見落とし）の双方で確実に検出される。
2. **`Detectorの版を上げない（profileの固定が旧版のまま通る）`（`D2-02d.mjs:27`）:**
   - 置換元を `'2+secretlint.14.1.0'` から `'3+secretlint.14.1.0'`（置換先は `'1+secretlint.14.1.0'` のまま）に改めている。
   - **評価: 妥当。** `secretlint.test.mjs`（5 件）および `eval:dlp`（参照ホスト `ticket-output.dlp.json` の版固定不一致）で確実に検出される。残りの D2-02d 欠陥 4 件も RV-03 のコードへそのまま適用・検出されることを確認した。

### 全体の縛り方の評価

R-03 の修正の本質である「(1) 原文と写しの両方を lint する」「(2) 写しが原文と一致するときは 1 回だけ lint する」「(3) 同一範囲の重複排除と開始・終了位置順の整列」「(4) いずれかの異常・例外・途中 abort での fail closed」「(5) 版 3 への引き上げと profile・consumer 型の固定」は、試験と欠陥注入一覧の両面で実質的にしっかり縛られている。残る隙間は M-03 に挙げた細かな境界条件のみである。

---

## 5. 確かめなかった範囲

指示の制約または対象外のため、以下は実行・検証していない。

- **PostgreSQL 結合試験（`pnpm run test:postgres`）:** Docker／PostgreSQL を用いる試験および欠陥注入は未実行（RV-03 の差分は SQL・PostgreSQL 経路に触れていない）。
- **欠陥注入ランナーの実実行（`scripts/fault-injection.mjs`）:** 実行禁止のため未実行。`test/scripts/fault-injection.test.mjs` による適用確認と、静的読解による検出経路の検証のみ行った。
- **配布検査・ベンチマーク・外部結合スクリプト:** `pnpm run package:check`（tarball 展開後の `test/consumer/app.ts` 実ビルドを含む）、`pnpm run bench:dlp`（独立 3 run の p99・メモリ成長検査）、`pnpm run bench`、`pnpm run bench:list`、`pnpm run test:retraced`、`pnpm audit` は未実行。ただし `test/consumer/app.ts:254` と `packages/dlp-secretlint/dist/index.d.ts` の型整合は目視で確認し、64 KiB 入力の `detect` 実行時間はインライン実行で計測した。
- **実データ・他バージョンの Secretlint:** 検証は合成文字列および pin 済みの `@secretlint/core` 14.1.0 のみで行っている。
