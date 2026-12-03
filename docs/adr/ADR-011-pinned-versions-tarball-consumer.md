# ADR-011 | バージョン固定と実tarball consumerで検証する

- Status: proposed
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3

## Context

workspace sourceでのみ成功する検証を避ける（07 §4）。

## Decision

依存は正確な版で固定し、配布物はtarballを空のconsumerへinstallしてimport/compile/実行で検証する。

## Alternatives

workspace内の試験のみ。

## Security invariants

INV-19

## Verification evidence

G0では未実施（パッケージ未作成）。A1-06で実施。

## Rollback

—
