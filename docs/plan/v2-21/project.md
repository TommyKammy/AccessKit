# V2-21　Projectの分類変更と第2資源の組込み

[ADR-064の再利用条件](../../adr/ADR-064-first-release-policy.md)を[参照ホスト](../../../examples/reference-host/README.md)で検証する。対象は合成の本人HTTP。製品13単位の実装と公開APIを変えず、Ticketで使う認証、期限、Facadeの経路、一覧の計画適用、取引と再送を共用した。[実行記録](../../measurements/V2-21-project.md)に確認結果を示す。

## 参照した規則と適用範囲

[旧D10の比較例](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/plan/d10-scope.md)から、本人担当の判定、同じテナントの管理者、読取と更新の権限分離、連絡先と請求コードを採った。旧例にあった原文権限付き管理者の例外は引き継がない。[ADR-069](../../adr/ADR-069-structured-read-protection.md)により、`RESTRICTED` は全員の開示・更新候補から外す。`pii:read_raw` をトークンで申告してもメールのマスクを解除しない。以前の[Workspace/Project](../../adr/ADR-044-workspace-project-fixture-and-membership-revocation.md)の所属管理や旧セッションの比較試験は維持する。

| 条件 | Ticket | 今回のProject |
|---|---|---|
| 閲覧可能な行 | 本人担当かつ制限なし | agentは `owner_id` が本人の行、managerは同一テナントの行。いずれもアーカイブ済みは必須拒否 |
| 応答 | id、title、status | id、name、部分マスク済みのcontact_email。変更前だけbilling_codeを含む |
| PATCH | title、status | name。変更前だけbilling_codeも候補。変更後は混在する要求全体を拒否 |
| 認証と更新 | 本人の所属と権限版、行版を再確認 | 同じ。読取にはread_scope、更新にはread_scopeとwrite_scopeの両方が必要 |
| 監査 | 決定監査と成功outbox | 同じ分離に加え、開示時のマスク・除外項目と、機密化した項目への更新拒否を項目名で記録。空一覧の成功は `allow` とし、実際の開示がないので `masked_fields` と `removed_fields` は両方とも空配列にする |

`GET /v1/projects`、`GET /v1/projects/:id`、`PATCH /v1/projects/:id` と受領証照会2経路を、Ticketとは別のホストとDBで実行する。IDはテキスト順で、継続には不透明なcursorを使う。Projectはstatusフィルターを提供しない。旧例のUUID形式、版の数値入力、MCP・代理実行の互換性は対象外。

## 変更と反映の順序

1. [生成入力](../../../examples/reference-host/config/project-contract.mjs)の請求コード分類から、契約版、更新の上限、内部の読取索引、外部Schema、catalogを生成する。ポリシーにはホストが定めた上限と生成された項目の積だけを渡す。新しい項目を追加しても自動的に役割に許可しない。
2. `pnpm run build:project` は現行の `project/2` だけを[内部用の設定](../../../examples/reference-host/config/project.generated.json)に保存する。ファイル全体に分類を含むため外部に公開しない。`project/1` は試験用に生成する。実行中にリクエストやJWTから分類を選択できない。
3. [起動時の照合](../../../examples/reference-host/src/project/settings.mjs)で既定の期待版、列、公開項目、マスク、監査対象、許可上限と保護設定を確認する。ホストは版別の読取・更新項目を独立に保持し、catalogの欄と各操作、agent・managerの4つの許可規則の項目、主体種別、所有者条件を照合する。両版とも、認可属性と禁止項目、読取・更新それぞれのアーカイブ済み必須拒否、詳細・一覧・PATCHの公開Schema全体を独立した期待値と照合する。必須項目、追加項目の禁止、値の制約、内部メタの除去に差があれば起動しない。両版の期待値は[起動試験](../../../test/contracts/v2-21-project.test.mjs)で確認する。[合成DB](../../../examples/reference-host/db/project/schema.mjs)に現行のポリシーとcatalogのダイジェスト、契約版を登録する。アプリ、配送、所有者の接続を分離する。
4. [Projectホスト](../../../examples/reference-host/src/project/host.mjs)はDBの実列を読み、`owner_id` と `archived` を認可用の属性にする。非開示の請求コードも内部契約を検証する。名前は1〜80文字で制御文字を認めず、固定検査と英語の追加検査を通す。メールアドレスは先頭1文字とドメインが残るため匿名化とは扱わない。
5. 版の切替ではDBの有効な参照を同時に変更して権限版を進める。旧版の処理中応答、旧cursor、旧版の新規更新を拒否する。確定済みの操作の再送は現在の許可で本文を作り直し、受領証と監査イベントを増やさない。

## 停止と復旧

[実PG試験](../../../packages/plan-kysely/test/project.pg.mjs)では、詳細の許可を挿入した直後に別接続で行を更新する。取消を確認できたとき、503と同じ相関IDの失敗監査1件だけが残り、マスク・除外・拒否の各項目列が空になることを確認する。[試験記録](../../measurements/REL-13-audit-fixes.md)を参照。

照合に失敗したら該当操作を停止する。旧契約の請求コードは開示範囲が広いため、自動的に戻さない。受領証と未配送の成功イベントを残し、[取引と監査配送の復旧手順](../v2-19/db-and-audit.md)に従って確定結果を照合する。Projectの決定監査はDBへの保存まで、成功イベントは合成受信先への配送までを確認する。業務DBの移行手順や外部監査基盤の運用保証は扱わない。
