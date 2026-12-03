# ADR-021 | 生成validatorをcoreに内包し、Ajvのruntime helperを自前実装に置き換える

- Status: accepted（A1-02、2026-12-03 PO決定）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-004（固定Schemaの事前生成）を補う。G0-05 §4の`packages/validator`と、G0-02の「生成validatorをdistに同梱しない」判断を置き換える

## Context

A1-02で次の3つが同時には成り立たないことが分かった。

- contracts/11 §1: `compilePolicy(policy, policyRef, catalog, catalogRef, provider)`はpure coreにあり、`stage: 'schema'`のエラーを返す（schema段の検査を自分で行う）。
- Q03／G0-05 §4: `@accesskit/core`は外部依存0。生成validatorは別パッケージ`packages/validator`に置き、runtimeでajvのhelperに依存する。
- G0-02: 生成validatorをAccessKitのdistに同梱すると、上流コード（Ajvのruntime helper）も同梱することになるため不採用とした。

Ajv 8.20.0のstandalone出力が上流から読み込むのは、`ajv/dist/runtime/equal`（`uniqueItems`。中身はfast-deep-equal）と`ajv/dist/runtime/ucs2length`（`minLength`/`maxLength`をcode point数で数える）の2つだけである（G0-04）。

## Decision

- build時にAjv（rootのdevDependency、8.20.0固定）で、凍結パックの`policy.schema.json`と`catalog.schema.json`から`packages/core/src/generated/schema-validators.ts`を生成し、コミットする。生成は`scripts/build-validators.mjs`で行う。
- Ajvの2つのhelperは、`packages/core/src/schema-runtime.ts`に置いた自前実装（`jsonEqual`、`codePointLength`）への相対importに書き換える。上流コードはコピーしない。許可した2つ以外のhelper、`require`、`eval`、`Function`、動的import、時刻の参照が出力に現れたらbuildを失敗させる。
- 生成物の同一性は`pnpm run check:generated`（`pnpm test`の一部）で検査する。手で編集したり、schemaとずれたりすると失敗する。
- 同等性は次の2つの差分試験で確かめる（`test/scripts/validators.test.mjs`）。
  - 自前helperとAjvの元のhelperの比較。
  - 生成validatorと、試験時にAjvがcompileしたvalidatorの比較。fixtureと、seedを固定したランダム変異で行う。
- `packages/validator`は作らない。`@accesskit/core`の依存は0のままで、5引数の`compilePolicy`の契約も変えない。

## Alternatives

- B: `@accesskit/validator`を別パッケージにし、runtimeでajvに依存させる（G0-05の計画どおり）。`compilePolicy`の契約を変えて6番目の引数でvalidatorを受け取る必要があり、consumerのinstall木にajv・fast-uri等が入る。
- C: coreに構造検査を手書きし、Ajvはテストのオラクルにだけ使う。依存は0になるが、Schemaと実装の二重正本になる（ADR-004がValibotを却下したのと同じ理由）。

## Security invariants

- INV-07（未登録入力の拒否）、INV-18（不変revision）。
- 生成物はschema段の形の検査だけを行う。semantic validation（contracts/11 §1.3）は`compile.ts`で行う。
- validatorに渡すのは、`compilePolicy`が`JSON.stringify`→`JSON.parse`で作ったデータだけのコピー。getter・prototype・JSON以外の値は届かないので、自前helperはJSONの値だけを扱えばよい。

## Compatibility

公開APIは変わらない。G0-05 §4の最小ディレクトリから`packages/validator`がなくなる。ajvはrootのdevDependencyで、publishするパッケージの依存にはならない。

## Verification evidence

A1-02（`docs/measurements/A1-02-validator-compile.md`）:

- 差分試験で不一致0（既定2,000件、20,000件でも0）。
- coreのbundle（esbuild、minify）は8.2 KiB gzip。
- helperをわざと壊すと（UTF-16単位で数える、等値を常に偽にする）、試験が失敗することを確認した。

## Rollback

案Bへ移るには、生成物を別パッケージへ移し、`compilePolicy`の契約を変える。案Bを採る場合は、契約変更のADRが別途必要になる。
