# ADR-001 | CASLを無改造のProviderとして採用する

- Status: accepted（G0-05 D1、2026-12-03 PO決定。ADR-017と同時）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3

## Context

認可エンジンを自作せず、成熟したOSSの照合機能を使う方針（01 §3.1）。

## Decision

@casl/ability 7.1.3を公開API（createMongoAbility、subject、can）だけで使うRuleMatchProviderを実装する。Fork・内部import・patchはしない。

## Note（A1-04）

`packages/provider-casl`（`@accesskit/provider-casl`）として実装した（`docs/measurements/A1-04-provider-casl.md`）。

- 1 rule = 1 abilityで、常に実体のsubjectで判定する。
- 生成する条件は`$eq`と`$in`だけ。CASL 7.1.3では`$and`がすべて一致してもfalseになるため使わない。
- 同じfieldに同じ演算子を2回使うruleは表現できないので、`unsupported`（compileは`UNSUPPORTED`）にする。
- CASLは`package.json`の厳密pinで7.1.3に固定する。版を上げるときは、挙動を固定した試験と参照providerとの差分試験を通すことを条件にする。

## Note（DOC-01、2026-12-05 PO決定）

- strict/1とこのproviderを維持する。Cedarは比較PoC（G0-06）で評価し、結果はADR-034で採否を決める。Cedar Providerの製品実装はしない。
- AccessKitの認可意味論（Default Deny、mandatory denyの優先、tenant境界、属性欠落のerror、fieldの和集合）はcoreが持ち、このproviderは照合だけを担う。providerを替えても、これらの保証は参照matcherとの差分試験で確かめる。
- 再評価のきっかけはADR-034に記録する（strict/1の拡張が必要になったとき等）。

## Alternatives

Fork（追随負荷）、完全自作（正しさの責任増加）、Casbin/Cedar/Cerbos（現時点で不適合が出ていない）。

## Security invariants

INV-01, INV-03, INV-04

## Verification evidence

G0-03: fixture全件一致、差分20,000件で不一致0、CASL挙動の固定化テスト8件。G0-04: provider単体gzip 6.6 KiB、hot p95 約14〜30µs。

## Rollback

Provider portで参照matcherや他エンジンへ差し替え可能な境界を維持する。
