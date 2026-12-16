# ADR-007 | I1の一覧は参照DB向けの限定query planで行う

- Status: accepted（DOC-02、2026-12-16 PO決定。根拠は下のVerification evidence。PostgreSQLへの適用はADR-037）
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

- I1-02（2026-12-05、[記録](../measurements/I1-02-restricted-query-plan.md)）: planの型と規則は[ADR-038](ADR-038-query-plan-contract.md)。追加条件のうち、次を確かめた。
  - NULL・属性欠落、mandatory deny、COUNT、ページング（ORDER BY id LIMIT kの前方一致）、未対応条件（unsupportedで一覧を拒否）: coreの性質試験と、型の緩いSQLiteの表での性質試験（実DBの取得結果）。
  - 一覧の経路: ページは単体GETの本文を並べたものと同じ。各行は単体の経路で読み、不一致はページ全体を拒否する。
  - planはDBに依存しない型付きの値で、SQLへの適用はcoreの外（参照ホストの`plan-sql.mjs`）。
  - NOT NULLでない列: 03 §5の「欠落意味論を明示」の方法で適用した（ADR-038 §4。下の追加条件の読み替えは2026-12-05 PO決定）。
- I1-03（2026-12-05、[記録](../measurements/I1-03-list-cursor.md)）: cursor（server-side handle、キーセット）とfilterは[ADR-039](ADR-039-list-cursor-and-filter.md)。I04（別の主体・filter・epoch・policy・期限で拒否）、キーセットのページの連結が単体GETと一致すること、filterを全行が開示するfieldに限ることを確かめた。
- 残り: 更新・失効の競合（I03）はI1-04。

## 追加の受入条件（DOC-01、2026-12-05 PO決定）

I1-02・I1-03・I3-01で、単体認可（`authorize`）と一覧（plan）の意味論の一致を、**実DBの取得結果**まで含めて検証する。次を重点的に確かめる。

- NULL・属性欠落: planで欠落・NULLの行が一覧に出るか否かが、単体判定のerror（INV-05）と食い違わない。NOT NULLでない列の条件は適用不能として一覧を拒否する（03 §5）。
  - 読み替え（2026-12-05 PO決定、ADR-038）: 03 §5に従う。DB上のNOT NULLか、欠落の意味論（NULLは欠落、必須属性の`IS NOT NULL`）を明示したadapterなら適用してよい。どちらもなく、NULLでNOTがunknownになる場合は適用不能として一覧を拒否する。
- mandatory deny: denyの否定がNULLでunknownにならず、単体でdenyの行が一覧に出ない。
- COUNT・ページング・cursor: 未許可行が件数・順序・cursorの位置に影響しない（INV-12）。cursorはscope・epoch・期限に束縛する。
- 未対応条件: planに変換できない条件は、無条件検索ではなく一覧の拒否（unsupported）にする。
- planはDBに依存しない型付きの値として出し、SQLへの適用はcoreの外（参照ホスト、後続のKysely adapter: ADR-037）に置く。

## Rollback

—
