# ADR-035 | 判定に束縛しない投影（ホストが示すfield集合）

- Status: deferred（DOC-01、2026-12-05 PO決定D13。具体的な需要が確認されるまで保留）
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-025（投影の束縛）、ADR-026、ADR-027、ADR-008（dlpの単独利用）

## Context

既存の認可基盤を持つホストが、AccessKitのData Protectionだけを使いたい場合がある。現行の`projectRead`・`protectRead`・`validateWrite`は、AccessKitの`CompiledPolicy`と`AuthorizationDecision`を必須にしている（ADR-025）。この束縛は、判定したpolicy・行・actionと異なるfield集合で投影する誤りを防ぐ安全上の性質である。

## Decision

- 認可に基づく許可リスト投影は、Authorization Decisionとの束縛を維持する（PO決定D12）。
- Detectorと、認可に依存しないマスク処理の単独利用は、`@accesskit/dlp`（D2）で提供する（ADR-008）。
- ホストが示すfield集合で投影する別entryは、具体的な需要が確認されるまで作らない。作る場合は、field集合の出所の信頼（誰が・どのpolicyで決めたか）をevidenceに残す方法と、既定のentryと混同しない名前・型を、このADRで定める。

## Alternatives

- いま別entryを追加する: 需要がないまま保証の弱い入口を増やす。却下（Finish Before Expand）。
- 束縛を外す: field認可の強制（INV-08、INV-09）が弱まる。却下。

## Security invariants

INV-08、INV-09

## Compatibility

なし（保留）。採用すれば後方互換のexport追加。

## Verification evidence

—

## Rollback

—
