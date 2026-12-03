# ADR-007 | I1の一覧は参照DB向けの限定query planで行う

- Status: proposed
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3

## Context

巨大結果の後フィルタは件数・cursorから漏れる（03 §5）。

## Decision

tenant条件AND、登録カラムの等価/有限IN、grantのOR、denyの否定だけを持つ論理planを作り、DB adapterがparameter bindで適用する。任意SQLは扱わない。

## Alternatives

任意SQL変換、後フィルタ。

## Security invariants

INV-12

## Verification evidence

I1で検証（I02、I04）。

## Rollback

—
