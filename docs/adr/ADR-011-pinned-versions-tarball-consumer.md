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

G0では未実施（パッケージ未作成）。A1-06で実施した（`scripts/package-check.mjs`、記録は[A1-06](../measurements/A1-06-contract-property.md) §4）:

- `pnpm pack`したtarballを、workspaceの外の空のconsumerへ`--ignore-scripts`でinstallした。
- そこから実行（fixture F01〜F32）・型検査（strict、`skipLibCheck: false`）・esbuildのbundleを行い、importがconsumer内に解決されることを確かめた。
- 依存は正確な版で固定した（`@casl/ability` 7.1.3、devのfast-check 4.10.3・esbuild 0.28.2）。CIのactionも、commit SHAで固定した。

採否はPOが決める。

## Rollback

—
