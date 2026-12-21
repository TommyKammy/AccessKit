# REL-05　セキュリティ文書と報告窓口（2026-12-22 JST）

[REL-04](REL-04-api.md)の `47e7754` を起点に、[セキュリティガイド](../security-guide.md)と[報告の案内](../../SECURITY.md)を追加した。製品コード、公開API、検査条件、依存、lock、審査値は変更していない。

## 報告窓口の扱い

POの指定により、窓口は後日決定する。現時点では未開設と明記し、公開の場への投稿を避けることと、合成データで準備できる情報を案内した。外部サービスの設定変更・報告の送信はしていない。

**[ADR-064 第4節](../adr/ADR-064-first-release-policy.md)の窓口要件は未充足。** 公開前にPOが非公開の連絡先を指定し、受付担当が非公開で受け取れることを確認する。`SECURITY.md` を更新し、[REL-14](../plan/first-release.md)で掲載内容と確認記録を照合する。連絡先の候補、非公開の報告本文、受信内容はこの記録に残さない。

## ガイドと実装の照合

| 利用者が判断すること | 根拠と確認 |
|---|---|
| どこまで保護されるか | [本人HTTPの契約](../plan/v2-05/ticket-contract.md)、[末端の許可と部分マスク](../plan/v2-16/protection.md)を照合。配列の位置、部分マスク後に残る情報、別経路の扱いを明記した。[DOC-17](DOC-17-review-findings.md)のR-06・07・12に関係する旧経路、DB読込量、低水準APIの再確認、catalog上限を扱った。release noteへの反映は別途確認する。 |
| どの文字列を検査できるか | [回帰試験](../../test/scripts/security-guide.test.mjs)で表の検査器IDと分類を実装に、必須指定と処置をTicketの入力・出力設定に照合した。別の場所で文書の出力処置変更、分類の変更、1行の削除を独立に試し、3件とも試験が失敗した。 |
| 言語と検査先 | [固定検査と追加検査](../plan/v2-17/dlp.md)を区別した。英語の合成例だけを対象とし、日本語や混在文への拡大、実データの精度、実ホストの送信許可を判断していない。 |
| 何を止め、どう照合するか | [実際の詳細](../../test/integration/live.sh)で検出時404と停止時503、[一覧](../../test/integration/live-list.sh)で2件目の拒否・停止時の503とカーソル0件を確認した。[更新](../../test/integration/live-write.sh)では検出時404、許可時200、停止時503。停止中の新規更新を取り消し、再起動後も確定済み操作の照会・再送は受領証のみ。業務版は2、受領証と成功outboxは各1件、配送1件を確認した。 |

## 回帰検証

検証記録を加える前の Git tree `41ed844363cef85147c0722b8ce91acd24dceb75` を系列ごとに空の場所に展開し、`pnpm install --offline --frozen-lockfile --ignore-scripts` を実行した。macOS arm64、Node 26.13.0、pnpm 12.23.0、TypeScript 6.0.3、使い捨てPostgreSQL 17.12 UTF8。外部サービスや共用DBへの接続は行っていない。

- `pnpm run test:presidio`、`pnpm run test:ticket` を他の重い試験から分けて実施。新規起動、両サービス再起動2回、Analyzer単独、Anonymizer単独の順に、合成Contactの初回ページは162、127、104、131、126 ms。初回のTicket一覧・詳細は全条件で200、決定監査は各条件2件。実サービスの検出・非検出各3件、応答不正・期限超過・停止各2件とProjectの取消も合格した。起動試験は正式な性能判定に使わない。
- `pnpm run build` と `pnpm run test` で型、生成、依存境界、単体・契約試験を確認した。`pnpm run sbom:workspace` で得た59コンポーネントと依存グラフは[REL-02](REL-02-workspace.cdx.json)と一致した。
- `pnpm run package:check -- --offline` と `--ticket-postgres` 付きの両方でQuickstart、Gateway単体、Web 9単位、24 bundleを確認した。PG付きではTicket・ProjectのHTTPと配送も確認した。`node scripts/check-distribution.mjs` で両結果を照合し、13梱包と利用側lock 3件のSHA-256は[REL-02](REL-02-boundaries.md)と全件一致した。
- 旧資料、保証照合表、凍結29件の照合は合格。外部レジストリの再照会、GitHub Actions、正式性能試験、実ホスト観測、公開は行っていない。

| AK_SEED / AK_RUNS | test | test:postgres | 同コマンドのGate | 生成HTTP | 更新確定 |
|---|---:|---:|---:|---:|---:|
| 20261203 / 2,000 | 931 | 179 | 4 | 2,000 | 52 |
| 20261220 / 500 | 931 | 179 | 4 | 2,000 | 67 |

表の失敗・取消・省略は0件。生成HTTPはGateの内数。確定応答の喪失後の照会・再送、監査の配送確認喪失後の重複排除、検査先停止・応答不正・期限超過時の更新取消を両seedで確認した。変更した文書のローカルリンク218件の参照先も確認した。
