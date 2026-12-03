# ADR-020 | テストランナーにNode組込みの`node:test`を使う

- Status: accepted（G0-05 D5、2026-12-03 PO決定）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3（G0で追加）

## Context

計画はVitestを候補にしていたが、Vitestは依存13個で、過去にUI/API server経由のcriticalなadvisoryがある。G0のPoCは`node:test`＋fast-checkで119件を問題なく実行できた。

## Decision

A1以降の単体・契約・property試験は`node:test`（Node 26）＋fast-checkとする。TypeScriptのテストはtsc出力（またはNodeの型除去）を対象に実行する。UIを扱うU1でPlaywrightを別途判断する。

## Alternatives

Vitest（機能は豊富だがdev依存とadvisory面が大きい）。

## Security invariants

—（S19）

## Verification evidence

G0-03: 119 tests pass。

A1-06: fast-check 4.10.3をdev依存に入れ、property試験（`test/property/`）で使い始めた。seedは`AK_SEED`、件数は`AK_RUNS`で、A1-02〜A1-05の自前PRNGの試験と同じ値を使う。失敗時は、fast-checkがseed・path・縮小した反例を出力する。

## Rollback

Vitestへの移行はテストAPIの差分が小さいうちなら容易。
