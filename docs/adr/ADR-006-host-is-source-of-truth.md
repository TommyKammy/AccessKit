# ADR-006 | ホストの権限版と業務DBを正本にする

- Status: accepted（DOC-02、2026-12-16 PO決定。根拠は下のVerification evidence）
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

- I1-04（[記録](../measurements/I1-04-write-transaction.md)、ADR-040）: I03。更新は、ホストのtransactionの中で、ホストのDBから作り直したsnapshot・epoch・versionで判定し直す。判定とtransactionの間の失効は何もcommitしない。
- I1-03・I1-04・I1-08b・I1-08c（[I1のGateの報告](../measurements/I1-08e-i1-gate-report.md) §2・§4）: I10。epochはホストのDBが進め、無関係な主体の`STALE_CONTEXT`率は0（変更200回、2つのfixture）。
- I3-01b（[記録](../measurements/I3-01b-toctou-rls.md)、ADR-037）: PostgreSQLでも、更新は主体・tenant・ticketのlockの下でホストのDBから判定し直す。I3-03a・I3-03c（[記録](../measurements/I3-03a-interleaving.md)、[記録](../measurements/I3-03c-recheck.md)）: 読取りと一覧も、判定の後にホストのDBで確かめる。
- AccessKitは判定結果をキャッシュしない: coreは状態を持たない純粋な関数である（ADR-002、accepted）。
- DOC-02（[記録](../measurements/DOC-02-adr-review.md)）で、上の証拠をここにまとめた。

## Rollback

—
