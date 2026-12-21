# V2-16　構造化読取と検査後の封印（2026-12-21 JST）

V2-15の `dfc2d6c` を基点に、[ADR-065 §3](../adr/ADR-065-unified-architecture.md)と[ADR-066 §3](../adr/ADR-066-public-api.md)に従って封印を集約した。封印の実装と期待例を `15a7e1f` に記録し、[ADR-069](../adr/ADR-069-structured-read-protection.md)のPO採択を `6ad3f09` に記録した後、[構造化読取](../plan/v2-16/protection.md)を実装した。Ticketの契約、PATCHの範囲、依存、lockfileは変更していない。

## 今回実装した範囲

- **INV-09・10**　[protectRead](../../packages/protector-json/src/protect.ts) が判定直後に許可項目をコピーし、設定を適用する。検査を指定した場合は残った文字列の名前と値を凍結して渡す。置換範囲、固定値と検査の証跡を検証し、同じコピーに適用する。書込可能な項目の置換は拒否する。返却された本文を開示に使わない。
- **INV-10・11**　最終Schemaと出力上限を検査し、UTF-8を一度確定する。`SealedJsonBytes` は内部型に留める。`ProtectedResponse` は元のバイト列を閉じ込め、`copyBytes()` は毎回独立したコピーを返す。ホストが任意に作ったオブジェクトを真正と判定する公開機能はない。強制経路は保護処理が返した結果だけを使う。
- **INV-16**　[詳細・一覧・更新応答の共通処理](../../packages/enforcement/src/dlp.ts)は検査器に文字列を一つずつ渡す。未完了の検査を検査不要に切り替えない。検査中断、拒否理由、予算、証跡と最終確認を維持する。更新後の応答を止める処理と、Ticketが確定前の検査失敗で取引を取り消す処理を区別する。
- **配布**　`draftRead`、`sealDraft`、`ReadDraft` と下書き関連型をパッケージの公開入口から除いた。パッケージ内の[単体試験](../../packages/protector-json/test/draft.test.mjs)は内部の途中状態も確認する。[利用側](../../test/consumer/app.mjs)では公開名、内部パスと `./testing` の拒否、検査成功時のバイト一致、失敗時の応答なし、[型の解決](../../test/consumer/app.ts)を確認した。Gatewayの経路登録の整理はV2-18。

## 構造化読取と独立した期待例の照合

[合成Contact](../../test/consumer/structured.mjs)で実際の生成契約とCASLの判定を使い、[手書きの投影モデル](../../test/contracts/v2-16-structure.test.mjs)と製品の結果を照合した。

| 対象 | 確認結果 |
|---|---|
| 末端の許可 | 6項目の空集合を除く全63通りで出力と検査順序が一致した。親、非開示項目、未知IDへの許可は登録できなかった |
| マスク | [期待値7件](../../test/contracts/v2-16-masks.json)は採択前に旧protectと照合済み。今回は製品の読取で7件とも一致。不明確なメールと電話は固定値に置換した |
| 構成と入力 | 版・型・索引の不一致、未分類、未対応の制約やマスクを登録時に拒否。非開示の必須欠落、末尾要素の未知キー、疎な配列、アクセサ、行版違いを拒否した。任意項目の省略、nullと空配列を保持した |
| 検査と封印 | 詳細と一覧で同じbytesを返した。末尾要素の検査失敗、必須検査なし、ページ共通予算の超過、区間不正、書込項目の置換、置換後の長さ違反、出力上限超過を拒否した。検査待ちの元データ変更や取得済みコピーの変更は応答に反映されなかった |
| 配布とWeb | インストールしたtarballから同じContactの要素別置換と拒否を確認。生成済みデータだけを渡す追加試験では、Nodeとworkerdで合成認証のGatewayから詳細200、no-store、部分マスク、メール検出、非開示項目の除外と未知キーの拒否を確認した。実行bundleにTypeBoxとcontractの入力はなかった |

構造化したContactは合成データと組込み検査器で確認した。以下の実PresidioとPostgreSQLによるTicketの検証は、従来の平坦な契約の回帰試験である。構造化SQLフィルターと構造化PATCHは対象外。

## 実行記録

macOS arm64、Node 26.13.0、pnpm 12.23.0。ルートのlockfileのSHA-256は `c0a56885e55ef7049e170bc0552808f83f41d439d7e48caebbeed61b621759b7`。合成データのみ使用。ステージした内容から `git archive` で `v2/` を除いた一時コピーを作成し、`pnpm install --offline --ignore-scripts --frozen-lockfile` 後にルートを確認した。

| ルートの検証 | 結果 |
|---|---|
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test` | 型、再生成、依存境界、870件合格、省略0。構造化読取11件を含む |
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test:postgres` | 一時PostgreSQL 17.12で165件合格、省略0 |
| `pnpm run package:check` | 14 tarball、利用側の型・実行、26 bundle合格 |
| `node scripts/fault-injection.mjs I3-04d --allow-dirty --only DLP` 、`--only 保護の失敗`、`--only shownFields` | 検証用コピーで変更前の試験が成功し、検査省略、拒否無視、予算の分割、検査器の確認漏れ、保護失敗の無視、固定値による絞込みを6件中6件検出 |
| `pnpm run bench` | 既存予算に3回とも合格 |
| `pnpm run bench:dlp` | 既存の検査器・一覧・期限・メモリ予算に3回とも合格 |

両workspaceを用意した作業ツリーでは[V2-12のWeb試験](V2-12-web-smoke.md)でNodeとworkerdの実行を確認した。`integration/ticket/` の `build.sh`、`live.sh`、`live-list.sh`、`live-write.sh` で生成物の一致、ローカルの実Presidioで検出と停止、一覧2件目の拒否、更新の取消・再送を確認した。凍結仕様29件のハッシュが一致した。

旧 `v2/` はNode 22.12.0で `pnpm run typecheck`、`pnpm run test:unit`（集計上123件合格、省略1件）、`pnpm run package:check`（Node・workerd）に合格。`AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000 node --import tsx scripts/with-fixtures.ts test:live test:gate` は一時PostgreSQL 16と実Presidioでlive 24件・gate 7件とも省略0で合格した。旧言語別の観測では日本語人名の合成例が本文と配列内の各10件すべてで原文のまま残った。検査処理の成功だけでは日本語の検出精度を保証できない。

Week 6の判定と追加の性能追求の保留は維持する。GitHub Actions、独立レビュー、実ホスト観測、公開は未実施。
