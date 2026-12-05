# ADR-005 | 許可リスト投影を先に行い、マスクは任意、最後に封印する

- Status: accepted（DOC-01、2026-12-05 PO決定。根拠: D1-01〜D1-03の実装（投影・固定文字列マスク・封印・write DTO）と、E1-04 Gateの統合の負の試験（未許可field漏えい0、未検査データ配送0）。redact不採用はADR-026）
- 経緯: proposed（redact導入延期の推奨付き）
- PO決定（G0-05 D8、2026-12-03）: @pinojs/redactは導入延期。D1-02は許可リスト投影＋固定文字列マスクで実装する
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3

## Context

deny-listだけでは未知fieldが漏れる（04 §2）。

## Decision

登録済み許可fieldだけで新しいtreeを作り、固定文字列のマスクを適用し、serialize済みbytesを封印する。@pinojs/redactはI1/D1では導入延期（平坦DTOで不要、`restore()`と参照共有の制約が増える）。

## Alternatives

redactを投影の代わりに使う（未知fieldが残る）。

## Security invariants

INV-09, INV-10

## Verification evidence

G0-04: redactの`serialize:false`で`restore()`と参照共有を確認。

D1-01: 許可リスト投影を`@accesskit/protector-json`の`projectRead`として実装した（新しいnull-prototypeのtree、未知キー・型のwhole reject、出力schema。ADR-025）。マスクと封印はD1-02で扱う。

D1-02: 固定文字列のマスク・remove・blockの保護profileと、UTF-8 bytesに確定した防御コピーの応答を実装した（ADR-026）。@pinojs/redactは採用しない案をADR-026に記録した（平坦DTOでは不要）。

D1-03: write DTOの検証`validateWrite`を実装した。readの投影とは別の入口で、writeの判定・同じresource version・同じactionに束縛し、未知・禁止fieldは全体拒否する（ADR-027）。

## Rollback

nested DTOが必要になった時点でredact採用を再評価。
