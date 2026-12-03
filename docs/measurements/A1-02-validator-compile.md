# A1-02 | Policy/catalog validatorとcompile

- 実施日: 2026-12-03 JST
- ブランチ: `a1/02-validator-compile`（A1-01 `36e4354`の上）
- 受入: A08、A09、A12（compile側）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Ajv 8.20.0（build時のみ）

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/core/src/compile.ts` | `compilePolicy`。schema・semantic・providerの3段で検査し、不変の`CompiledPolicy`を返す。部分成功はない |
| `packages/core/src/compiled-registry.ts` | compile済みの内部状態をモジュール内の`WeakMap`に置く（非公開）。`compilePolicy`が返したobjectだけが登録されるので、偽造や複製した`CompiledPolicy`は評価に使えない（A1-03で使う） |
| `packages/core/src/generated/schema-validators.ts` | 凍結Schemaから生成したvalidator（ADR-021。コミットした生成物） |
| `packages/core/src/schema-runtime.ts` | Ajv helperの代わりに使う自前実装（`jsonEqual`、`codePointLength`）と`utf8ByteLength` |
| `packages/core/src/limits.ts` | 04 §5の上限値、identifierとopaque tokenの判定 |
| `scripts/build-validators.mjs` | validatorの生成。`--check`で、コミットした生成物との差分を検査する |
| ルート`package.json` | devDependencyに`ajv 8.20.0`を追加。scriptに`build:validators`と`check:generated`を追加し、`test`に`check:generated`を加えた |
| ADR | ADR-021を追加（PO決定）。ADR-004に注記を加えた |

実装しないもの（scope外）: `authorize`と判定優先順位（A1-03）、CASL provider（A1-04）、fieldsとevidence（A1-05）。

## 2. compilePolicyの処理順と、契約の解釈

1. **予算:** policyのcompact JSON（`JSON.stringify`）のUTF-8が64 KiBを超えたら、parseとschema検査の前に`LIMIT_EXCEEDED / semantic`を返す。
   - JSONにできない入力は`INVALID_POLICY / schema`になる（`undefined`、関数、循環参照、BigInt、例外を投げるgetterや`toJSON`）。
2. **schema:** catalogとpolicyのJSONを`JSON.parse`したコピーを、生成validatorで検査する。
   - 以後はこのコピー（policyはdeep freeze済み）だけを使う。呼出し側のobjectは変更も凍結もしない。getterは1回だけ読まれ、compile後に入力を変更しても結果に影響しない。
3. **semantic:**
   - ref: 契約のキーと完全に一致すること。id・revisionが渡した定義と一致すること。`semanticsVersion`が`strict/1`以外なら`UNSUPPORTED`。
   - catalog: 名前の一意性、`action.fields`と`hardProhibitedFields`がfields定義に含まれること。
   - rule数の合計が256以下。
   - rule: 次の順に検査し、最初の違反を返す。
     - rule IDがdeny・grant横断で一意であること。
     - 登録済みのrole・type・actionであること。
     - 条件属性が登録済みで、値の型がcatalog属性型と一致すること。
     - `eqPrincipalId`はstring属性だけに使えること。
     - `in`の値に重複がないこと。
     - scalar文字列が2,048 UTF-8 bytes以下であること（超過は`LIMIT_EXCEEDED`）。
     - grantのfieldsがactionのfieldsに含まれ、hardProhibitedでないこと。
4. **provider:**
   - `version`・`prepare`・`matchRules`を1回ずつ読む。
   - deny→grantの順に並べた、deep freeze済みのrule配列で`prepare`を呼ぶ（`this`はprovider）。
   - 例外、不正な戻り値、`handle`の欠落は`INVALID_POLICY / provider`。`code: 'unsupported'`は`UNSUPPORTED`。
5. **成功時:** `{policyRef, catalogRef, tenantId, providerVersion}`だけを持つ凍結objectを返す。refは検査済みのコピー。

契約に書かれていない部分を次のように決めた。いずれも拒否する側に倒している。

- 入力は**JSONの形**で扱う。`undefined`のプロパティや関数は捨て、`toJSON`を適用する。ホストがシリアライズしてdigestを計算するのと同じデータを検証・compileする。
- refのキーは完全一致とする（余分なキーも欠落もsemantic段の`INVALID_POLICY`）。
- `digest`とprovider `version`はopaqueな値だが、空白・制御文字のない可視ASCIIで、256文字以下に限る（evidenceに載るため）。
- 予算超過の判定はschema検査より先に行う。schema違反を含んでいても、64 KiBを超えれば`LIMIT_EXCEEDED`になる。

## 3. 検証

`pnpm install --frozen-lockfile --ignore-scripts && pnpm test`: **54 tests / pass 54 / fail 0**。typecheck、`check:generated`、`check:boundaries`も全て成功。

| ファイル | 件数 | 内容 |
|---|---:|---|
| `packages/core/test/compile-policy.test.mjs` | 36 | P01〜P16（期待値は凍結fixture。providerが呼ばれないことも確認）、schema段21種、JSONにできない入力9種、getter、上限の境界（scalar 2,048/2,049 bytes、絵文字、64 KiBちょうど/+1 byte、rule 256/257）、型の不一致、catalogの整合7種、ref 15種、provider 18種、不変性、決定性（キー順を変えても同じ結果） |
| `packages/core/test/exports.test.mjs` | 5 | 公開exportは定数と`compilePolicy`だけ。内部module（registry、generated）はexports外 |
| `test/scripts/validators.test.mjs` | 6 | 生成物の同一性、生成物のimport制限、helperの差分、生成validatorとruntime Ajvの差分 |
| `test/scripts/check-boundaries.test.mjs` | 7 | A1-01から変更なし |
| 型試験 | — | `typeof compilePolicy`が契約の`declare function`と同一 |

**差分試験**（seed 20261203、件数は`AK_SEED`・`AK_RUNS`で変更可）:

- `jsonEqual`対`ajv/dist/runtime/equal`。
- `codePointLength`対`ajv/dist/runtime/ucs2length`。
- `utf8ByteLength`対`Buffer.byteLength`。
- 生成validator対runtime Ajv（policy・catalogのランダム変異）。

既定の2,000件、`AK_RUNS=20000`のいずれでも不一致は0だった。変異の結果には、schemaを通るものと通らないものの両方が含まれることもassertしている。

**試験が欠陥を検出すること:** build済みの`dist`に次の8通りの欠陥を1つずつ入れ、毎回試験が失敗することを確認した（失敗件数1〜13）。

- `codePointLength`がUTF-16単位で数える。
- scalarのbyte検査がない。
- policyRef idの照合がない。
- catalogRefの照合がない。
- `jsonEqual`が常に偽。
- rule配列をfreezeしない。
- rule IDの重複検査がない。
- hardProhibitedがfieldsに含まれるかの検査がない。

生成物の末尾に1行加えると、`check:generated`がexit 1になることも確認した。

## 4. 性能・サイズ（初期値）

計測は他のプロセスが動いている状態で行い、負荷と温度は制御していない。stub providerで計測しているので、CASLのprepareは含まない。

| 項目 | 値 |
|---|---|
| compile（例のpolicy、7 rules） | p50 0.021 ms / p95 0.029 ms（2,000回） |
| compile（256 rules、63,530 bytes、各2条件） | p50 0.64 ms / p95 0.73〜0.75 ms（1,000回） |
| core bundle（esbuild 0.28.2、minify、ESM、`compilePolicy`をimport） | 58,402 bytes / **8.2 KiB gzip**（目標≤20 KiB、08 §2） |
| core bundle（定数だけをimport） | 334 bytes / 244 bytes gzip（tree-shakingで生成validatorは入らない） |
| `dist`のJS合計（未bundle） | 235,532 bytes / 19.0 KiB gzip。tscがAjvの出力にインデントを付けるため、生成validatorは92.6 KB（TS）から219.5 KB（JS）に増える |

esbuildはrootの依存に加えず、`poc/g0`に入っているものを使い捨てのscriptから一度だけ使った（再現手順はA1-06で`scripts/measure`に入れる）。

## 5. 依存差分

- 追加: root devDependency `ajv 8.20.0`。推移的に`fast-deep-equal 3.1.3`、`fast-uri 3.1.9`、`json-schema-traverse 1.0.0`、`require-from-string 2.0.2`も入る。版、license、advisoryはG0-02で確認済み。
- これらはbuild時と試験時だけ使う。`@accesskit/core`の依存は0のまま（`check:boundaries`）。`pnpm pack --dry-run`の中身は`dist`、`LICENSE`、`package.json`だけ。
- `pnpm audit`: No known vulnerabilities found。

## 6. 安全上の残余リスク・未検証

- **catalogにbyte予算がない:** 04 §5に値がない。schemaの件数上限だけでも、理論上は数十MBになり得る。catalogは管理者設定（信頼済み入力）だが、上限値はPOの判断事項として残す。
- **予算判定のタイミング:** 予算は`JSON.stringify`した後で測っている。上限に達した時点で打ち切るわけではないので、巨大な入力ではシリアライズの費用がかかる（入力は信頼済みの管理設定）。
- **lone surrogate:** scalar文字列が単独のsurrogateを含んでいても拒否しない。byte数はU+FFFD（3 bytes）として数える。DBとの比較の意味論はI1で確認する。
- **validatorの`errors`:** 生成validatorは関数objectの`errors`に最後のエラーを保持する。キー名など入力由来の値を含むが、公開せず、次の検査で上書きされる。
- **`providerVersion`の取り違え:** compile時に1回読んだ値を固定する。authorize時に別のproviderと取り違えていないかの検査はA1-03で行う。
- **未実施:** fast-checkによるproperty試験（今回は自前の決定的PRNGで代用）、実tarball consumer、CI（いずれもA1-06）。
