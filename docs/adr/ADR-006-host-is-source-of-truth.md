# ADR-006 | ホストの権限版と業務DBを正本にする

- Status: proposed
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3

## Context

独立PDPのキャッシュだけでは失効とcommitの順序を保証できない（03 §4）。

## Decision

principal・membership・role・resource snapshot・epochはホストが組み立てて渡し、更新はホストのtransactionで再検証する。AccessKitは判定結果をキャッシュしない（I1）。

## Alternatives

PDP側キャッシュ（失効遅延）。

## Security invariants

INV-11

## Verification evidence

I1で検証（I03、I10）。

## Rollback

—
