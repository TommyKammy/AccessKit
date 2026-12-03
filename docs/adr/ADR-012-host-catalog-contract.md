# ADR-012 | ホストcatalogを独立した契約・fixtureにする

- Status: accepted（G0-05 D2、2026-12-03 PO決定）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）

## Context

contracts/11 v0.1は「hostのcatalog（登録type/action/role、条件fieldの型、開示・書込field、強制除外）も固定snapshotで渡す」としていたが、`AuthorizationRequest`にcatalogがなく、catalogのJSONも存在しなかった。F10（型違反）やF16（未登録action）の期待値はcatalogなしでは再現できず、「独立した期待値」として成立していなかった。

## Decision

- catalogを`contracts/catalog.schema.json`で定義し、合成例を`fixtures/catalog.example.json`に置く。
- catalogはpolicyと別にrevision/digestで固定する（`CatalogRef`）。管理者設定であり、利用者入力ではない。
- `compilePolicy`がpolicyとcatalogを照合し、`CompiledPolicy`は`catalogRef`に束縛される。`DecisionEvidence`と`QueryPlan`にも`catalogRef`を含める。
- 条件に使える`attributes`と、DTOの`fields`は別の名前空間とする（同名可）。actionは`direction: read|write`とaction別の`fields`を持つ。

## Alternatives

- catalogをpolicyに埋め込む: テナントごとに型定義が重複し、policy編集者が型を変えられてしまう。却下。
- catalogを型パラメータ（TypeScript）だけで表す: 実行時検証とfixtureの独立性がない。却下。

## Security invariants

INV-07（未登録入力の扱い）、INV-08（項目許可）。catalog不一致のpolicyは部分的にも有効化しない。

## Compatibility

v0.1の`AuthorizationRequest.policy/policyRef`を廃止（ADR-015と同時）。実装前のため移行コストなし。

## Verification evidence

authorization-cases F10/F16/F31/F32、policy-invalid-cases P02〜P10。A09/A11。

## Rollback

catalogをcompile引数から外すと型検証ができなくなるため、rollbackは「catalogをpolicy外部の固定定数として扱う」形に限る。
