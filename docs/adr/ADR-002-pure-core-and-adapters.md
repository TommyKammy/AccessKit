# ADR-002 | 純粋coreとadapterを分離する

- Status: accepted（DOC-01、2026-12-05 PO決定。根拠: A1-01以降のすべてのPRで`check:boundaries`が依存境界をCIで強制している（coreは依存0・時刻/乱数/`node:`/DOMなし、provider-caslは`@casl/ability`とcoreだけ、protector-jsonはcoreだけ、enforcementはcoreとprotector-jsonだけ）。`package:check`の実bundleでcore-authzにCASLが入らない（E1-04: gzip 10,004 bytes））
- 経緯: proposed（G0-04の計測で裏付け）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3

## Context

すべての依存を同梱すると用途別に導入できない（01 §5）。

## Decision

coreは外部runtime依存0・DOM/Node/IO非依存。provider、validator、protector、enforcementは別entry/パッケージ。依存方向はadapter→port、provider→core。

## Alternatives

単一パッケージ（不要な依存の混入）。

## Security invariants

INV-19

## Verification evidence

G0-04: core onlyのbundleは上流パッケージ0、gzip 2.5 KiB。

## Rollback

—
