# V2-18　Ticketの強制処理

[ADR-063](../../adr/ADR-063-integrated-ticket-contract.md)と[ADR-065 §2](../../adr/ADR-065-unified-architecture.md)に沿って、[参照ホスト](../../../examples/reference-host/src/ticket-detail/host.mjs)の `createTicketHost` が操作を一つのGatewayに登録する。SQLiteは詳細と構成に応じた更新・照会、PostgreSQLはさらに一覧を提供する。HTTPのパス、要求形式、開示項目は[統合契約](../v2-05/ticket-contract.md)を維持する。

## 要求と確定の責任

本人の資格、チャネル、取消信号、単調時計の期限、相関IDを要求ごとに結び付ける。期限は再判定で延長しない。資格の失効、所属、行版などの再確認は各操作が結果を確定する時点にも必要である。

| 操作 | 同じ要求で一度行う処理 | 別に必要な確認 |
|---|---|---|
| 詳細 | `readRoute` が `enforceRead` を呼び、許可された行を投影・検査・封印する。許可と拒否で同じ決定記録を共有する | 追加検査の前後に最新性を確認し、決定記録の完了を待つ |
| 一覧 | `listRoute` が計画を作り、`listPresenterOf` の検査予算をページで共有する。`listPage` は呼ばない | 件数制限前にSQLで認可し、先読みまで実体で確認する。先読みの本文は検査・開示しない。行集合の再確認、cursorと監査はホストの取引で確定 |
| 新規PATCH | `writeRoute` → `enforceWrite` で変更を検証する。更新後の読取認可・投影・固定検査・封印を取引内で1回行い、追加検査も1回とする | ロック後の項目権限と版、更新後の行の一致、確定直前の期限、確定後の受領証の可視性と行の最新性を検査する |
| 同一操作の再送 | 受領証を照合し、現在の行を `enforceRead` で新たに保護する。更新と成功outboxを増やさない | 現在の本文が不可なら受領証だけ、受領証も不可なら404。内容違いの409にも開示権が必要 |
| 受領証の照会 | パス・クエリの両形式が `receiptRoute` を使い、同じ操作IDを一度照会する。本文取得や本文検査は行わない | 照会後の所属と期限、受領証7項目を確認。ETagを付けない |

## 取引内の応答準備

[更新処理](../../../examples/reference-host/src/ticket-detail/operations.mjs)の `commit(command, context, prepareResponse)` は更新後に再取得・照合した `after` で `await prepareResponse(after)` を呼ぶ。判定と封印を[enforcement](../../../packages/enforcement/src/write.ts)に集め、入力・出力の固定検査で予算を共有する。

- `refused` は確定せず取り消す。`ready` でも追加検査が必須。ホストが受け取るのは判定だけで、応答のbytesを確定前に取り出せない。
- 業務行・受領証・成功outboxの確定が成功したら、同じ変更なしの `after` と、`prepared` に同じ `ready` オブジェクトを返す。ホストは版の不変性とDB上の一致を保証する。オブジェクトの複製、他の行、他の要求、二重準備、検査待ちのままの確定では本文を開示しない。
- 取引結果が不明なら503。同じ操作IDで照合し、自動的に再更新しない。確定後の開示には `visible` と `finalCheck` を使う。拒否時に検査をやり直して本文を開示しない。
- 単独の `enforceWrite` で取引内準備を使わない場合は従来の確定後の保護を維持する。この使い方だけではTicketの取消条件を満たさない。

## 配布と次工程

[検証記録](../../measurements/V2-18-enforcement.md)を参照。[ADR-070](../../adr/ADR-070-private-route-registration.md)に従い、合成関数を `@accesskit/gateway/facade` に移した。登録と送信長管理を非公開にし、Gateway本体では認可処理を読み込まない。旧workspaceの比較試験と旧ホストの独立試験は維持し、要求をそれらへ転送しない。確定応答を失ったときの照合と配送の再開は[V2-19の復旧手順](../v2-19/db-and-audit.md)を参照。
