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

## 追加の受入条件（DOC-01、2026-12-05 PO決定）

I1-02・I1-03・I3-01で、単体認可（`authorize`）と一覧（plan）の意味論の一致を、**実DBの取得結果**まで含めて検証する。次を重点的に確かめる。

- NULL・属性欠落: planで欠落・NULLの行が一覧に出るか否かが、単体判定のerror（INV-05）と食い違わない。NOT NULLでない列の条件は適用不能として一覧を拒否する（03 §5）。
- mandatory deny: denyの否定がNULLでunknownにならず、単体でdenyの行が一覧に出ない。
- COUNT・ページング・cursor: 未許可行が件数・順序・cursorの位置に影響しない（INV-12）。cursorはscope・epoch・期限に束縛する。
- 未対応条件: planに変換できない条件は、無条件検索ではなく一覧の拒否（unsupported）にする。
- planはDBに依存しない型付きの値として出し、SQLへの適用はcoreの外（参照ホスト、後続のKysely adapter: ADR-037）に置く。

## Rollback

—
