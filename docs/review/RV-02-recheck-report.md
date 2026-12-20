# RV-02 再確認

## 1. 実行したこと（コマンドと結果）

対象は commit `a3d167f`（親 `eca9c7a`、`git diff eca9c7a a3d167f` は 9 ファイル、+258 / -15）。clone 内のファイルは変更しておらず、終了時に `git status --porcelain` が空で `HEAD` が `a3d167f` のままであることを確認した。

| コマンド | 結果 |
|---|---|
| `git log -n 5 --oneline && git status --short && git diff --stat eca9c7a a3d167f` | clean、`a3d167f`（親 `eca9c7a`）、9 ファイル変更を確認 |
| `pnpm run typecheck && pnpm run check:generated && pnpm run check:boundaries && git diff --check` | すべて pass（`tsc -b`、契約型抽出・typetest、生成 validator 一致、13 パッケージ `boundaries ok`、diff 異常なし） |
| `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256` | **29 / 29 OK** |
| `node --test "packages/facade/test/read.test.mjs" "examples/reference-host/test/upstream.test.mjs"` | **30 / 30 pass**（fail 0）※1 |
| `node --test "packages/*/test/**/*.test.mjs" "examples/*/test/**/*.test.mjs" "test/**/*.test.mjs"` | **744 / 744 pass**（fail 0、cancelled 0、skipped 0、todo 0、約 22 秒）※1 |
| 反例・境界検証（インライン `node --input-type=module` 2 回、一時ファイル未作成） | R-05 再現 8 条件、非 stale 拒否 4 条件、`refreshPrincipal` 異常形・例外・getter 例外・ハング・abort 22 条件、RV-02＋G04 複合 8 条件、非 upstream `load`・DLP・500/503/404 応答を実行確認 |

※1 最初に sandbox 内で実行した際、loopback 接続が `EPERM` で遮断されたため、検査系と切り分けて `node --test` のみ loopback 許可下で実行した（独立レビュー報告 §1 と同じ条件）。

---

## 2. R-05 の判定

**判定: 解消**

### 根拠

1. **R-05 の再現条件での解消を確認（実行）:**
   独立レビュー報告と同じ構成（`createGateway` + `readRoute` + `upstreamLoad` + ホスト資格情報 `Authorization: Bearer ...` 付き mock `fetch` が `503` を返す設定）で、手元の `expectedAccessEpoch` が古い（`t1.p1` に対し `t1.p2`）次の 8 条件をすべて実行した。
   - 失効済み（`active: false`、認証前後ともに失効／認証後に失効）
   - membership 無効化（`active: true, membershipActive: false`）
   - 別 tenant（`tenantId: 'org-b'`）
   - grant なし（`roles: []`、および `kind: 'service'` で human 限定 grant のみ）
   - 無条件 `mandatory_deny`（`conditions: []`）
   - 更新後もなお stale（`t1.p1` vs `t1.p2`）

   いずれの条件でも **`upstreamCalls = 0`**（ホスト資格情報付きの外向き呼出しは 0 回）、HTTP 応答は **`404 not_found`**（upstream 障害の `503` やエラー本文は返らない）、`settled` は `status: 404, upstream: 'refused_before_call'`、かつ `planReasonCode` は更新後主体に対する正しい理由（`INACTIVE` / `TENANT_MISMATCH` / `NO_GRANT` / `MANDATORY_DENY` / `STALE_CONTEXT`）となった。参照ホストの結合試験（`examples/reference-host/test/upstream.test.mjs` の RV-02 試験）でも、Gateway 認証直後に `active: false`・`membershipActive: false`・`roles: []` へ変更した 3 条件がすべて upstream 0 回・`404` となることを確認した。

2. **周辺経路と不変性の確認（コードと実行）:**
   - **`refreshPrincipal` の異常系:** 省略、`undefined`、同期 throw、非同期 reject、`null`、数値、文字列、`[]`、`{}`、`expectedAccessEpoch` 欠落・非文字列、`principal` 欠落・`null`・非オブジェクト、空オブジェクト `{}`・空 epoch `""` の 17 条件すべてで `upstreamCalls = 0`、`404`、エラー文非漏えい、`settled` は `refused_before_call`（`STALE_CONTEXT` または `INVALID_INPUT`）となった。
   - **`refreshPrincipal` 呼出し回数と G04:** 非 stale 拒否主体では 0 回、初期 stale 主体では事前更新 1 回（許可される主体なら更新後の主体が `params`・`toLoaded`・`enforceRead`・DLP `confirm` に渡り、`evidence.retry` は `undefined`）、初期 stale に加えて呼出し中に epoch が動いた G04 複合時でも合計最大 2 回（`finalCheck` が 2 回連続 `'stale'` でも 2 回で打ち切り `404`）。G04 の 2 回目更新で失効・再 stale・`undefined`・`null`・形不正・例外となった場合はいずれも 2 回目の upstream を呼ばずに `404` となった。
   - **非 upstream 読込み（`load` が関数）:** `packages/facade/src/read.ts:260` が `setup.upstream !== undefined` で分岐しており、初期 stale 時も `load` 後に `enforceRead` が `authorize` 段階で更新し、`evidence.retry === 'authorize'`・`stale_retry` 指標・`upstream: undefined` を保っていることを確認した。
   - **status の整合:** 事前更新後に許可された主体での `toLoaded` 例外・`params` 例外は `500`、upstream `404` は `404`、upstream `500`/`503`/締切は `503`、出力 DLP 障害＋`confirm === true` は `503`（`confirm` には更新後の `accessEpoch` が渡る）となることを確認した。
   - **文書との整合:** `docs/adr/ADR-060-composed-routes-and-upstream.md`（G1-03c 節の注記と「RV-02で改めたこと」）、`docs/adr/README.md`、`packages/facade/src/read.ts` 冒頭、`docs/measurements/RV-02-upstream-stale.md` の主旨は実装と概ね一致している（細かな抜け・補足は §3 の P3 指摘に整理した）。

P0・P1・P2 の新規欠陥は見つからなかった。

---

## 3. 新しい指摘

P0〜P2 はなし。P3 を 3 件挙げる。

### M-01 | P3 | `enforceRead` 前の `refreshPrincipal` が既 abort 確認と `signal` 競争を行っていない

- **場所:**
  - `packages/facade/src/read.ts:260-266, 346-357`
  - `docs/measurements/RV-02-upstream-stale.md` §3・§7
- **内容:**
  1. `prepare` の実行中に締切超過やクライアント切断で `signal.aborted === true` になった後でも（または abort 済み `signal` で `route.handle` を呼んだ場合でも）、`read.ts:260-266` は `signal.aborted` を確認せずに `refreshPrincipal({ signal })` を呼び出す。直後の `enforceRead` 入口で止まるため upstream は呼ばれないが、非 upstream 読込み（`enforceRead` 内の `guard` が既 abort でコールバックを呼ばない）と非対称になっている。
  2. `refreshPrincipal` が `signal` を無視してハングした場合、`createGateway` 経由では Gateway の `within` が `deadlineMs` で `503` を返す（記録 §3「`prepare` と同じ」のとおり）。しかし `subjectOf` が `signal` と競争しないため、`refreshPrincipal` が settle するまで `route.handle` が完了せず、`settled` と `enforcement_result` 指標が抑止され、Gateway の `maxConcurrent` 枠も占有されたままになる（永久ハングなら永久占有）。また `route.handle` を直接呼ぶ場合は abort 後も戻らない。RV-02 以前に `refreshPrincipal` が `enforceRead` 内の `guard(signal, ...)` 配下にあった挙動（04 §4「外部呼出しは Abort を無視し得る」）との差であり、記録 §7 にも書かれていない。
- **再現（実行して確認）:**
  - `createGateway({ limits: { deadlineMs: 100 } })` で `prepare` を `160 ms` 待機させると、Gateway は `100 ms` で `503` を返した後、`160 ms` 時点で `refreshPrincipal` が `c.signal.aborted === true` のまま 1 回呼ばれた（`upstreamCount = 0`）。
  - `createGateway({ limits: { deadlineMs: 120, maxConcurrent: 1 } })` で `refreshPrincipal` を未解決 Promise にすると、1 本目は `121 ms` で `503` となるが、後続要求もハング中は `503`、`outcomes.length === 0` のままとなった。また `route.handle` 直接呼出しでは `signal.abort(TimeoutError)` 後 `100 ms` 待っても未解決（`STILL_HUNG`）だった。
- **直し方の案:**
  - 少なくとも `read.ts:260` の条件に `!signal.aborted` を足し、既に abort 済みの要求では `refreshPrincipal` を呼ばないようにする。
  - 加えて、ハング時に `enforceRead` と同じく即座に待ちを打ち切って `settled`・指標を出したい場合は `subjectOf` を `signal` と競争させる（`packages/enforcement/src/lifecycle.ts` の `guard` と同様）。`prepare` と同じく `maxConcurrent` 枠を settle まで保持する方針を採るなら、その制約と `settled` 抑止を `docs/measurements/RV-02-upstream-stale.md` §7 に明記する。

### M-02 | P3 | `subjectOf` のプロパティ参照が `try/catch` の外にあり、getter 例外で 404 でなく 500（`settled` なし）になる

- **場所:**
  - `packages/facade/src/read.ts:346-357`
- **内容:**
  `subjectOf` は `v = await f()` だけを `try/catch` で囲んでおり、直後の `const { principal, expectedAccessEpoch } = v as Record<string, unknown>` が `try/catch` の外にある。`refreshPrincipal` が `principal` または `expectedAccessEpoch` に例外を投げる getter（または Proxy）を持つオブジェクトを返した場合、例外が `handle` の外へ抜け、`404`（`settled` あり）ではなく Gateway の `500 internal_error`（`settled` なし）になる（エラー文は漏れない、upstream は呼ばれない）。`packages/enforcement/src/read.ts:195` がホスト返却オブジェクトの getter/Proxy 例外まで捕捉して `refused` に揃えているのと食い違う。
- **再現（実行して確認）:**
  `principal` getter が `throw new Error('getter-secret')` するオブジェクトを `refreshPrincipal` から返すと、`status: 500`, `body.code: 'internal_error'`, `upstreamCalls: 0`, `outcomes.length: 0` となった。
- **直し方の案:**
  `subjectOf` 内の型判定・分割代入（`read.ts:353-356`）を `try { ... } catch { return undefined; }` の中に入れる。

### M-03 | P3 | 試験・欠陥一覧の境界条件の抜けと、記録 §7 の小さな記述の正確さ

- **場所:**
  - `packages/facade/test/read.test.mjs:409-420`
  - `scripts/faults/RV-02.mjs:19-26`
  - `docs/measurements/RV-02-upstream-stale.md` ヘッダ・§7
- **内容:**
  1. **`subjectOf` の `null`／`principal` 検査が試験で縛られていない:** `read.test.mjs:418` の「形が違う」ケースは `{ principal: PRINCIPALS.agent }`（`expectedAccessEpoch` 欠落）の 1 件のみ。`refreshPrincipal` が `null` を返すケースがないため、仮に `read.ts:353` の `|| v === null` が抜けても（実行時には `null` 分割代入で `TypeError` → `500` になる欠陥）、全 744 試験が pass する。同様に `{ principal: null, expectedAccessEpoch: 'e1' }` がないため `read.ts:355` の `typeof principal !== 'object' || principal === null` が抜けても pass する。
  2. **複合・境界試験の抜け:** 初期 stale＋G04（呼出し中の epoch 移動）の同一要求複合（`refreshPrincipal` が最大 2 回であること、2 回目更新が失効・再 stale なら 2 回目の upstream を呼ばないこと）、および `refreshPrincipal` のハング／abort 時の試験がない。また `RV-02.mjs` の実行段（`read.test.mjs` と `upstream.test.mjs`）には非 upstream `readRoute` の stale 初期 epoch 試験が含まれていないため、`read.ts:260` から `setup.upstream !== undefined &&` を外す欠陥は `RV-02.mjs` 単体では検出されない（`pnpm test` 全体では `examples/reference-host/test/gateway.test.mjs:184` が `evidence.retry === 'authorize'` で検出する）。
  3. **記録の小さな記述差:**
     - `docs/measurements/RV-02-upstream-stale.md` §7 の 2 つめ「`refreshPrincipal` のない setup では、手元の epoch が古い upstream の読取りはいつも 404 になる（前は呼んでから `enforceRead` が拒否した。答えは同じ 404）」は、同記録 §1 の記述のとおり修正前は upstream 障害時に `503`（`toLoaded` 例外時は `500`）だったため、「upstream が正常なときの答えは同じ 404」と書くほうが正確である。
     - §7 の 1 つめで、`refreshPrincipal` が古い `principal` だけでなく整合する古い `expectedAccessEpoch` も合わせて返した場合は `planAccess` が `ok` となり upstream が呼ばれる点、および事前更新では `enforceRead` の `stale_retry` 指標が計上されない点（§3 で `evidence.retry` なしには言及済み）を補うと誤解がない。
     - ヘッダの「関係」に `INV-07`（失効・旧 epoch・非活性主体の拒否）と `INV-11`（最終確認）が落ちている。
- **根拠:** コード・試験・欠陥一覧の精読および実行による確認。
- **直し方の案:**
  - `read.test.mjs` に `refreshPrincipal` が `null`・`{ principal: null, expectedAccessEpoch: 'e1' }` を返すケース、初期 stale＋G04 複合（2 回更新／2 回目失効）、ハング／abort ケースを追加し、`RV-02.mjs` に `v === null` 検査の欠落・`setup.upstream !== undefined` の欠落（必要なら `gateway.test.mjs` または `read.test.mjs` の非 upstream stale 試験を段に含める）を加える。
  - `docs/measurements/RV-02-upstream-stale.md` のヘッダと §7 を上記のとおり補足する。

---

## 4. 試験と欠陥注入が直しを縛っているか

`scripts/fault-injection.mjs` の実行は禁止されているため、`test/scripts/fault-injection.test.mjs`（744 件に含まれ pass：全一覧の適用確認）の結果と、各編集箇所・試験アサーションの対応を静的に検証した。

### `scripts/faults/RV-02.mjs`（5 件）

| # | 欠陥 | 適用とビルド | 縛り方の評価 |
|---|---|---|---|
| 1 | 呼ぶ前の計画で `STALE_CONTEXT` を素通しする | 成立・型エラーなし | **有効。** `read.test.mjs` の RV-02 2 本目のうち更新後も `STALE_CONTEXT` のまま残る 5 条件（再 stale・refresh なし・`undefined`・例外・形不正）が upstream（500）へ到達し、`503 !== 404` および `up.seen` 非空で確実に落ちる。 |
| 2 | 呼ぶ前に主体を更新しない | 成立・型エラーなし（`as string` キャストで narrowing 維持） | **有効。** `read.test.mjs` の 1 本目（許可主体が `404 !== 200`）と 2 本目（`INACTIVE`/`TENANT_MISMATCH`/`NO_GRANT` が `STALE_CONTEXT` になる）、さらに `upstream.test.mjs` の RV-02 試験も落ちる。 |
| 3 | 更新した主体を `enforceRead` に渡さない | 成立・型エラーなし | **有効。** `read.test.mjs` の 1 本目が `refreshed` 2 回（期待 1 回）かつ `evidence.retry === 'authorize'`（期待 `undefined`）で落ち、`upstream.test.mjs` でも `evidence.retry` で落ちる。 |
| 4 | 更新の答えの形を確かめない | 成立・型エラーなし | **部分的に有効（弱点あり）。** `typeof expectedAccessEpoch !== 'string'` を外す変異で、`read.test.mjs:418`（`{ principal: PRINCIPALS.agent }`）が `planReasonCode: 'INVALID_INPUT' !== 'STALE_CONTEXT'` で落ちる（status は 404 のまま、upstream も 0 回のまま）。一方、`v === null` や `typeof principal !== 'object' || principal === null` の除去は試験ケースがなく縛れていない（M-03）。 |
| 5 | 更新が投げたら 500 にする | 成立・型エラーなし | **有効。** `read.test.mjs:417`（`refresh throws`）が `500 !== 404` で確実に落ちる。 |

### `scripts/faults/G1-03c.mjs` の改めた 1 件

- 対象: `STALE_CONTEXTも呼ぶ前に拒否する`（`if (first.status === 'deny' && first.reasonCode === 'STALE_CONTEXT')` → `if ((first.status as string) === 'never')`）。
- **評価: 妥当。** 編集自体は `RV-02.mjs` #2 と同一だが、G1-03c 一覧における元の意図「epoch が古いだけで本来許可される主体を、更新もせず呼ぶ前に 404 で拒否してしまう欠陥」を RV-02 後のコード構造に正しく移し替えており、`read.test.mjs` と `upstream.test.mjs` の両方で確実に検出される。

### 全体の縛り方の評価

R-05 の本質である「(1) `STALE_CONTEXT` を素通ししない」「(2) 呼ぶ前に 1 回更新して計画し直す」「(3) 更新済み主体を `enforceRead` へ引き継ぐ」「(4) `refreshPrincipal` の例外を 500 にしない」の 4 本柱は、試験と欠陥一覧の両面で確実に縛られている。残る隙間は M-03 に挙げた `subjectOf` の `null`/`principal` 分岐、非 upstream 経路を触らない条件（`setup.upstream !== undefined`）、初期 stale＋G04 複合、および abort/ハング周りのみである。

---

## 5. 確かめなかった範囲

指示の制約または対象外のため、以下は実行・検証していない。

- **PostgreSQL 結合試験（`pnpm run test:postgres`）:** Docker／PostgreSQL を用いる試験および欠陥注入は未実行（RV-02 の差分は `packages/plan-kysely` や SQL 経路には触れていない）。
- **欠陥注入ランナーの実実行（`scripts/fault-injection.mjs`）:** 実行禁止のため未実行。`test/scripts/fault-injection.test.mjs` による適用確認と、静的読解による検出経路の検証のみ行った。
- **配布検査・その他スクリプト:** `pnpm run package:check`、`pnpm run test:retraced`、`pnpm run eval:dlp`、`pnpm run bench*` は未実行。
- **実外部ネットワーク上の upstream:** `node:http` の loopback mock とインメモリ mock `fetch` でのみ確認し、実在の外部サービスや実 TLS／proxy 越しの通信は確認していない。
