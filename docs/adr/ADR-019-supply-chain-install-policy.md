# ADR-019 | 依存導入の供給網ポリシー

- Status: accepted（G0-05 D4、2026-12-03 PO決定）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3（G0で追加）

## Context

AGENTS.mdは公式registry、lockfile、license/advisory確認を求めるが、具体的な待機期間とscript方針が無かった。

## Decision

正確な版指定、公開から14日以上経過した版のみ（pnpm `minimumReleaseAge: 20160`）、`--ignore-scripts`と`onlyBuiltDependencies: []`、公式registryのみ、導入時にadvisory（GitHub Advisory DB）・license・保守者数を記録し、CycloneDX SBOMを生成する。緊急のセキュリティ修正で14日未満の版が必要な場合はPO承認とADR追記で例外にする。

## Alternatives

最新版を即時採用（乗っ取られた版を取り込むリスク）、範囲指定（ドリフト）。

## Security invariants

—（S19）

## Verification evidence

G0-02: @casl/ability 7.1.4、fast-check 4.11.0を14日ルールで見送り。pnpm audit 0件、SBOM 15 components。

## Rollback

待機期間の短縮はPO判断。
