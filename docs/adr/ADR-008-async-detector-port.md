# ADR-008 | 外部Detectorは非同期portと明示budgetで扱う

- Status: proposed
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3

## Context

重いNLPを必須依存にしない（04 §3）。

## Decision

DetectorPortはasync、deadline・件数・bytes上限付き。error/timeout/unsupportedは必須検査でblock。

## Alternatives

同期組込み、無制限retry。

## Security invariants

INV-16

## Verification evidence

D2で検証。

## Rollback

—
