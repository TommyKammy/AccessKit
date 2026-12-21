# D10　実装前の比較範囲

2026-12-20 JST。[D03のG4](d03-measurement-protocol.md#g4導入量と作業時間)に従い、D09の通常構成を起点とする。先にTicketの差を揃え、ProjectをA、D、DのMCPの順で追加し、分類を変更する。時間は作業の境界を端末の時計で記録する。共通の試験作成、個別の試験実行、自己レビュー、待ち時間、独立レビューを区別する。

## 比較の分母

- A は examples/baseline-casl/src の app.ts、db.ts、routes.ts、helpers.ts、project.ts。
- D は examples/v2-mvp/src の app.ts、ticket.contract.ts、ticket.policy.ts、ticket.protect.ts、ticket.routes.ts、ticket.session.ts、project.contract.ts、project.routes.ts。sessionは共通HTTPで使う部分とD09専用の確定処理を分け、全ファイルを含む値も併記する。
- DのみのMCP追加は ticket.mcp.ts、project.mcp.ts。D09の配送例 audit.delivery.ts はHTTP外で別掲。共通のDDL・シード、試験、計測器、配布パッケージ内部、既製ライブラリ、生成物はHTTPから除外する。JWT検証とPresidio通信クライアントを両案で共有し、DLP対象の選択・処理と監査は各案で実装する。
- HTTPは署名済み主体、テナント、ロールとスコープ、委任上限、一覧・詳細・PATCHの投影、拒否、版競合、更新と監査、マスクを照合する。Ticketはコメントと実Presidio、既存列の登録前後も比較する。D09の合成正本・配送停止は比較対象外。
- Project は UUID順、担当者、構造化された名称、連絡先メール、請求コード、版を持つ。manager は同テナント、agent は本人担当。projects:read と projects:write を分離する。原文は直接のmanagerで pii:read_raw が必要。名称と請求コードだけが書込候補。請求コードを INTERNAL から RESTRICTED に変更し、変更後は原文権限のある本人managerだけに開示、本人managerだけが更新可。Dの代理MCPは一覧・詳細を同じ条件で確認する。
- Aの既存ベンチはmanagerのJWTに原文権限を明示し、共通3操作の各30＋300回を連続実施する。従来DLP未適用のagentは実Presidio適用後に別枠でD03の各3＋25回、一覧10行へ揃える。正式な交互3組はD12。
