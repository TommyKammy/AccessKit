# ADR-018 | 運用指標portを設ける

- Status: accepted（G0-05 D3、2026-12-03 PO決定。E1-03で実装）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）

## Context

fail closedの設計では、設定ミス・catalog不整合・上流障害が「全件拒否」として静かに現れる。監査evidenceは個々の操作の証跡であり、拒否率の急増やDetectorのtimeout率を監視する用途には向かない。

## Decision

- `MetricsPort`（contracts/11 §3）をEnforcement層に置き、次の件数を出す: 判定のoutcome/reasonCode別、provider error、STALE_CONTEXT再試行、Detectorのok/error/timeout/unsupported、protection block。
- 原文・ID・属性値・検出断片をラベルにしない。tenant IDは既定でラベルにしない（カーディナリティとホスト方針で選択）。
- 指標の送出失敗は判定に影響させない。閾値・通知はホストの監視基盤で設定する。pure coreはMetricsPortに依存しない。

## Alternatives

- 監査outboxから集計: 監査対象外のread/denyが漏れ、配送遅延もある。却下。

## Security invariants

INV-14（証跡に原文なし）を指標にも適用する。

## Compatibility

Enforcementの任意注入。未設定ならno-op。

## Verification evidence

E05、脅威S27。

## Rollback

no-op実装に差し替える。
