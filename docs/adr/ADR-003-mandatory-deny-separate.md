# ADR-003 | mandatory denyを独立評価し、通常ルールはallow-onlyにする

- Status: proposed（G0-03で裏付け）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3

## Context

CASLは順序依存で、後のallowが先のforbidを上書きする（G0-03で確認）。

## Decision

mandatory denyとgrantを別々に照会し、denyの一致を先に確定する。1 rule = 1 ability とし、CASLのinverted rulesは使わない。

## Alternatives

CASLの順序付きabilityへdenyを混在（順序の誤りで強制禁止が破れる）。

## Security invariants

INV-03

## Verification evidence

G0-03: casl-semanticsのS02テスト、差分試験の「mandatory deny追加でallowが増えない」性質。

## Rollback

—
