# A1-01 | monorepoとpure契約

- 実施日: 2026-12-03 JST
- ブランチ: `a1/01-monorepo`（`g0/05-decisions`の上）
- 受入: Q03（境界試験の一部）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| ルート`package.json` | private、`engines.node >=26`（D6）、`packageManager pnpm@12.23.0`。devDependencyは`typescript 6.0.3`のみ |
| `pnpm-workspace.yaml` | `packages/*`。`minimumReleaseAge: 20160`、`onlyBuiltDependencies: []`（ADR-019）。`poc/g0`は別rootのまま含めない |
| `tsconfig.base.json` / `tsconfig.json` | strict、`exactOptionalPropertyTypes`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`、`erasableSyntaxOnly`、`isolatedDeclarations`、`composite`。`lib: ["es2023"]`、`types: []`。project referencesで`packages/core`をbuild |
| `packages/core` | `@accesskit/core`。contracts/11 §1の公開型（`src/contract.ts`）と閉じた値集合の定数（`src/constants.ts`）。exportsは`.`と`./package.json`のみ。依存0 |
| `scripts/check-boundaries.mjs` | 依存境界の検査（後述） |
| `scripts/extract-contract-types.mjs` | パックのcontracts/11 §1のTypeScriptブロックを型試験用に抽出 |
| テスト | `packages/core/test/contract.typetest.ts`（型の同一性）、`packages/core/test/exports.test.mjs`、`test/scripts/check-boundaries.test.mjs` |

実装しないもの（Issueのscope外）: `compilePolicy`／`authorize`（A1-02〜05）、validator（A1-02）、CASL provider（A1-04）。

## 2. 契約との一致の確かめ方

- **型:** 凍結パックのcontracts/11 §1のコードブロックをそのまま抽出した型（`contract-11.generated.ts`、gitignore）と、`@accesskit/core`がexportする20の型を、型レベルの同一性（`Equal<A, B>`）で比較する。`tsc --noEmit`が通れば一致。
- **型試験が差異を検出すること:** `src/contract.ts`を4通り改変し、全て型検査が失敗することを確認した（`ignoredRoleCount`を省略可能に、`ReasonCode`の値を変更、`principalKinds`のreadonlyを除去、`RuleMatchProvider.version`のreadonlyを除去）。`@ts-expect-error`で`Equal`が偽になり得ることも常時検査。
- **定数:** `REASON_CODES`・`PRINCIPAL_KINDS`・`ATTRIBUTE_TYPES`・`CONDITION_OPS`は、契約本文のunion型から取り出した値と順序まで一致することをnode:testで確認。版数（`schemaVersion: 1`、`catalogVersion: 1`、`strict/1`）も同様。

## 3. 依存境界の検査（`pnpm check:boundaries`）

`packages/core`に対して次を検査し、違反があれば1行ずつ出してexit 1。未登録のpackageを置いた場合も違反にする。

- `dependencies`／`peerDependencies`／`optionalDependencies`／`bundleDependencies`が空。
- 実効tsconfig（`extends`を辿る）の`lib`にDOM系がなく、`types`が`[]`（Node・DOMの型を参照できない）。
- `src/`のimport／export／動的import／requireは`src/`内の相対パスだけ（bare、`node:`、URL、`src/`外への`../`は違反）。
- `/// <reference>`、`declare global`、`declare module`、時刻（`Date.now`、`new Date(`、`performance.now`）と乱数（`Math.random`、`crypto.getRandomValues`／`randomUUID`）を使わない（contracts/11 §1: 評価器は時刻・乱数を生成しない）。
- 出力した`.d.ts`が外部の型パッケージを参照しない。

各違反を合成packageで再現するテストを`test/scripts/check-boundaries.test.mjs`に置いた。検査は正規表現による静的検査であり、文字列連結で組み立てた動的importなどは検出できない（型側の`lib`・`types`制限と併用する前提）。

## 4. TypeScriptの選定（G0-05 D7）

同じworkspace（本Issueの成果物一式）で両方の版を試した。

| 観点 | 7.0.2（2026-07-08公開） | 6.0.3（2026-04-16公開） |
|---|---|---|
| `tsc -b`（project references）、`.d.ts`・declaration map出力 | 成功 | 成功 |
| 型試験・境界検査・node:test（12件） | 全て成功 | 全て成功 |
| 出力（`dist`、map以外） | 6.0.3と同一 | 7.0.2と同一 |
| パッケージ構成 | 本体＋platform別native binary 20種（lockfileに21件。darwin-arm64は26 MB） | JSのみ1件（24 MB） |
| プログラムから使うAPI | `unstable/*`のみ | 安定したcompiler API |
| license / advisory | Apache-2.0 / なし | Apache-2.0 / なし（`pnpm audit` 0件） |

**決定: 6.0.3に固定。** 判定基準（project referencesと`.d.ts`出力）では差がなく、出力も同一のため、供給網（ADR-019: lockfileの件数、native binaryの監査しやすさ）と、A1-06以降でAPI reportやlintがcompiler APIを使う可能性を優先した。使っているcompiler optionは7.0.2でも全て通るため、7系の安定APIが出た時点で移行を再判断する（移行時は`dist`の差分比較で確かめる）。

## 5. 検証コマンドと結果

```bash
pnpm install --frozen-lockfile --ignore-scripts   # 成功（typescript 6.0.3のみ）
pnpm test        # tsc -b → 契約抽出 → 型試験 → 境界検査 → node:test 12件 pass / 0 fail
pnpm audit       # No known vulnerabilities found
pnpm licenses list   # typescript (dev) Apache-2.0
cd packages/core && pnpm pack --dry-run   # dist、LICENSE、package.jsonのみ
```

## 6. 残余リスク・次Issueへの持越し

- `CompiledPolicy`は契約どおり4つのreadonly fieldだけを持つ型。偽造したobjectを`authorize`へ渡された場合の扱い（内部のWeakSet等による拒否）はA1-02/03で決めて試験する。
- `dist`のsource map・declaration mapが、tarballに含まれない`src`を指している。A1-06（tarball consumer）でmapを同梱しないか`src`も同梱するかを決める。
- 定数の値集合（`REASON_CODES`等）を公開APIに含めた。名前と形の固定はA1-06のAPI reportで確認する。
- CIは未設定（A1-06の範囲）。現状の検証はローカル実行のみ。
