# ADR-074 npm スコープの変更

採択済み（2026-12-28、PO決定）。npm が組織名 accesskit を利用不可としたため、無料組織 accesskit-js を作成し、13製品の公開名に `@accesskit-js/` を使う。旧名の取得待ちや個人名での公開は選ばない。

GitHub v0.1.0 のソースを利用中のホストは、移行時に依存宣言と import の `@accesskit/` を `@accesskit-js/` に変更する。非公開の参照ホスト、検査、配布用アーカイブ名、利用側 lock も同期する。外部依存の版と API の挙動は変更しない。

過去のタグと検証記録は維持する。新候補には再固定・再検証と [npm 公開判定](../plan/rel-07/publication.md) が必要。今回の決定は公開準備までとする。

実装は OpenAI Codex（GPT-6）。独立レビューは未実施。
