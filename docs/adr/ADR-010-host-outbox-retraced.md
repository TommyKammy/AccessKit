# ADR-010 | ホストoutboxからRetracedへ配送する

- Status: proposed
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3

## Context

AccessKitに監査DBとViewerを重複実装しない（05 §3）。

## Decision

AccessKitはDecisionEvidenceを返すだけ。ホストが業務更新と同一transactionでoutboxへ書き、Retracedへat-least-onceで配送する。I1はmock契約まで、実結合はI1-09。

## Alternatives

PDPから直接監査送信（commitと不整合）。

## Security invariants

INV-14, INV-15

## Verification evidence

I1で検証。Retracedの保守状況はI1-07前に確認（G0-02の残課題）。

- I1-05（[記録](../measurements/I1-05-operation-receipt-outbox.md)、ADR-041）: 参照ホストは、確定する更新と同じtransactionで、監査eventを`audit_outbox`に、receiptを`operation_receipts`に書く。どちらかが書けなければ業務更新ごとrollbackする。eventは作成後に変えない（配送の状態だけ変わる）。配送とmock契約はI1-07。

## Rollback

—
