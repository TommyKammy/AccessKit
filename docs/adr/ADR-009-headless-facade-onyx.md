# ADR-009 | Headless FacadeとOnyx公開コーパスの隔離

- Status: proposed
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3

## Context

一般proxyや出力DLPだけではRAG文書の認可を保証できない（05 §4）。

## Decision

限定routeのFacadeとし、Onyxは公開承認済みKB専用インスタンスに限定する。

## Alternatives

汎用reverse proxy、混在ACLコーパス。

## Security invariants

INV-17, INV-20

## Verification evidence

I2で検証。

## Rollback

—
