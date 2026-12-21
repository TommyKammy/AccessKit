# ADR-036 | 操作主体と委譲のモデル

- Status: deferred（DOC-01、2026-12-05。AIエージェント・委譲を扱う連携の着手前に起案する）
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 03 §1（AI代理操作は委譲契約の完成まで許可しない）、ADR-014（`principalKinds`）、ADR-033

[ADR-064](ADR-064-first-release-policy.md)でMCP・代理実行を初回から除外した。[ADR-068案](ADR-068-deferred-mcp-delegation.md)は関連試験の保存と再開前の審査を扱う。本ADRの保留と `strict/1` は維持する。

## Context

業務アプリでは、操作を依頼した人間、実際の操作主体、サービスアカウント、AIエージェント、委譲された権限、操作対象のテナント・リソースを区別する必要がある。現行のstrict/1は`principalKinds`が`human`と`service`だけで、委譲を表現できない。03 §1は、委譲契約ができるまでAIによる代理実行を許可しないとしている。表現できない操作は許可されないので、現状は安全側である。

## Decision

いまは契約を変えない。AIエージェント・委譲を扱う連携の着手前に、次を定めるADRを起案する。

- requester（依頼した人間）とactor（実行主体）の分離、委譲の範囲（action・resource・期限）の表現。
- 委譲されたactorの権限が、requesterの権限と委譲範囲の積を超えないこと。
- クライアントやLLMが自己申告した主体・ロール・所属を信頼しないこと（03 §1）。
- 委譲の失効とepoch（ADR-016）の関係、evidenceの項目。
- semanticsVersionの変更とmigration（02 §3のADR規則）。

## Alternatives

- いまstrict/1を拡張する: 利用者のいない契約を先に固定することになる。却下。

## Security invariants

INV-01、INV-06

## Compatibility

採用時はsemanticsVersionの変更（互換性の変更）になる。

## Verification evidence

—

## Rollback

—
