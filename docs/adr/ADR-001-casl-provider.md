# ADR-001 | CASLを無改造のProviderとして採用する

- Status: accepted（G0-05 D1、2026-12-03 PO決定。ADR-017と同時）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3

## Context

認可エンジンを自作せず、成熟したOSSの照合機能を使う方針（01 §3.1）。

## Decision

@casl/ability 7.1.3を公開API（createMongoAbility、subject、can）だけで使うRuleMatchProviderを実装する。Fork・内部import・patchはしない。

## Alternatives

Fork（追随負荷）、完全自作（正しさの責任増加）、Casbin/Cedar/Cerbos（現時点で不適合が出ていない）。

## Security invariants

INV-01, INV-03, INV-04

## Verification evidence

G0-03: fixture全件一致、差分20,000件で不一致0、CASL挙動の固定化テスト8件。G0-04: provider単体gzip 6.6 KiB、hot p95 約14〜30µs。

## Rollback

Provider portで参照matcherや他エンジンへ差し替え可能な境界を維持する。
