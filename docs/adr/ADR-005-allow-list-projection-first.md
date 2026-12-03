# ADR-005 | 許可リスト投影を先に行い、マスクは任意、最後に封印する

- Status: proposed（redact導入延期の推奨付き）
- Date: 2026-12-03
- Owner: 未定（G0-05で決定）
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

## Rollback

nested DTOが必要になった時点でredact採用を再評価。
