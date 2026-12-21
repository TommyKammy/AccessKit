# V2-15　Ticketの行・項目認可と一覧計画

[ADR-063のTicket契約](../v2-05/ticket-contract.md)と[ADR-065の責任分担](../../adr/ADR-065-unified-architecture.md)に基づく実装記録。[公開API](../v2-11/public-api.md)と `strict/1` は維持する。[検証記録](../../measurements/V2-15-authorization.md)に独立モデル、実体判定、実PostgreSQLの比較結果を示す。

## 判断を共有する範囲

[主体の読取り](../../../packages/core/src/principal.ts)と[候補の選択](../../../packages/core/src/candidates.ts)をcoreの内部で共有する。`authorize` は行の実体、`planAccess` は資源型を渡す。呼出しごとに主体を検証して凍結し、結果を別の要求や別の権限版で再利用しない。

1. 入力構造と上限、コンパイル済みポリシーの出所、providerの版、登録型・操作を検証する。行では未使用の属性を含めて登録と型を確認する。
2. 権限版、テナント、本人と所属の有効性を順に確認する。未登録roleは許可根拠にせず、humanとserviceを区別する。
3. 主体種別・登録role・操作・資源型から必須拒否と許可の候補を選び、候補全体が必要とする属性と、操作から禁止項目を除いた項目上限を確定する。必須拒否の空のrole配列は全roleが対象。
4. 行では必須属性の欠落をエラーとする。条件照合は[CASL provider](../../../packages/provider-casl/src/provider.ts)に実体を渡し、必須拒否を先に処理する。拒否が一致したら許可候補は照合しない。providerの失敗・未対応はエラーであり、許可には使わない。

| 経路 | 候補選択後の処理 |
|---|---|
| 詳細・更新 | [authorize](../../../packages/core/src/authorize.ts)は一致したgrantの項目の和集合を操作の上限に絞る。許可の根拠に主体、操作、テナント、行ID、行版、権限版、ポリシーとcatalogの参照を含める |
| 一覧 | [planAccess](../../../packages/core/src/plan.ts)は本人IDを束縛し、候補の条件と必須属性を計画にする。フィルターに使える項目の上限は候補grantすべてに共通する項目。[plan-kysely](../../../packages/plan-kysely/src/index.ts)でテナント、属性の妥当性、必須属性の存在、許可条件、否定した必須拒否をLIMIT前に適用する |
| 一覧の返却 | [Facade](../../../packages/gateway/src/facade/list.ts)で先読みを含め各行を再認可する。計画と実体の不一致時はページ全体と続きの発行を取り消す |
| PATCH | 変更対象全体を検証する。ホストがロック下で権限版・現在行・操作別の項目権限を再確認する。許可外の項目が混じれば全体を拒否する。更新後の読取可否は別に判断する |

Ticketは担当者が本人で制限行でないことが必要。読取は `id, title, status`、更新は `title, status` が上限。[生成済みcatalog](../../../examples/reference-host/config/ticket-detail.generated.json)はホストのcatalogと起動時に照合する。所属・資格の失効、scope、項目権限、期限、取引の直前確認はホストが担う。所属や担当が元の値に戻っても、権限版や行版が変わった要求の判定は破棄する。

## 旧authz-caslから引き継ぐ保証

| 移植元の試験 | 初回製品での対応 |
|---|---|
| [provider.test.ts](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/packages/authz-casl/test/provider.test.ts) | テナントをまたぐ許可を拒否する。項目ごとの上限と混在PATCHの原子拒否を[共通HTTP試験](../../../test/integration/write-cases.mjs)で確認する。マスク・検査の実行はV2-16・17で扱う |
| [sql-compiler.test.ts](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/packages/authz-casl/test/sql-compiler.test.ts) | [ADR-038](../../adr/ADR-038-query-plan-contract.md)に従い、NULLの属性は欠落として扱う。必須属性のNULLは否定条件を評価する前に除外する。項目制限を独立した行の拒否に変換しない |
| [property.test.ts](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/packages/authz-casl/test/property.test.ts) | [独立した期待値と実PGの試験](../../../packages/plan-kysely/test/ticket-authorization.pg.mjs)でテナント、NULLと否定、許可項目、バインド、ページ境界を照合する。[未対応条件の試験](../../../test/contracts/v2-15-authorization.test.mjs)で旧演算子の混入を拒否する |

旧CASLの規則順による上書き、項目指定の `cannot`、独自のSQLコンパイラは持ち込まない。条件は `eq / in / eqPrincipalId` に限定する。明示的な条件なしのgrantは `strict/1` の既存規則を維持し、Ticketでは担当条件を必須とする。旧代理評価とMCPは[ADR-068の保存対象](../v2-13/deferred-mcp.md)。旧workspaceの削除はV2-26で別に判定する。
