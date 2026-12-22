# ADR-010 | ホストoutboxからRetracedへ配送する

> [ADR-071](ADR-071-preview-export-boundaries.md)（2026-12-22）による変更。初回配布ではRetraced adapterを試験専用に移し、監査イベントと送信先の契約を維持する。

- Status: accepted（DOC-02、2026-12-16 PO決定。根拠は下のVerification evidence。細部はADR-041・043・046・048）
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

I1で検証。Retracedの保守状況はI1-07の着手時に確認した（G0-02の残課題。下のI1-07）。

- I1-05（[記録](../measurements/I1-05-operation-receipt-outbox.md)、ADR-041）: 参照ホストは、確定する更新と同じtransactionで、監査eventを`audit_outbox`に、receiptを`operation_receipts`に書く。どちらかが書けなければ業務更新ごとrollbackする。eventは作成後に変えない（配送の状態だけ変わる）。配送とmock契約はI1-07。
- I1-07（[記録](../measurements/I1-07-audit-port-retraced-mock.md)、ADR-043）:
  - 監査port（`@accesskit/audit`）と、Retraced adapter（`@accesskit/audit/retraced`、v1.13.1のPublisher APIに対するmock契約）を加えた。
  - 参照ホストのoutbox配送を加えた: at-least-once、eventIdは不変、lease、backoffとjitter、`Retry-After`、dead letter、送信前のscopeの照合。配送の失敗はcommitを変えない。
  - **Retracedの保守状況（2026-12-05、GitHub APIの読取り）:**
    - archivedではない。licenseはApache-2.0。
    - 最後のreleaseはv1.13.1（2024-11-06）で、2年以上新しいreleaseがない。
    - mainへの最後のcommitは2025-08-26（README）で、その前は2025-05-24の依存更新。
    - open issueは32件。公開されたsecurity advisoryは0件。
    - releaseとcommitは止まっている。監査portはRetracedに依存しないので、実結合（I1-09）でRetracedを採るか、別のadapterにするかを決める。

## Rollback

—
