# V2-16　検査後の封印と構造化読取の検証（2026-12-21 JST）

V2-15の `dfc2d6c` を基点に、[ADR-065 §3](../adr/ADR-065-unified-architecture.md)と[ADR-066 §3](../adr/ADR-066-public-api.md)に従って封印を集約した。**V2-16は進行中**。平坦なDTOと固定マスクの拡張については、[ADR-069案](../adr/ADR-069-structured-read-protection.md)のPO判断を要する。Ticketの契約、PATCHの範囲、依存、lockfileは変更していない。

## 今回実装した範囲

- **INV-09・10**　[protectRead](../../packages/protector-json/src/protect.ts) が判定直後に許可項目をコピーし、設定を適用する。検査を指定した場合は残った文字列の名前と値を凍結して渡す。置換範囲、固定値と検査の証跡を検証し、同じコピーに適用する。書込可能な項目の置換は拒否する。返却された本文を開示に使わない。
- **INV-10・11**　最終Schemaと出力上限を検査し、UTF-8を一度確定する。`SealedJsonBytes` は内部型に留める。`ProtectedResponse` は元のバイト列を閉じ込め、`copyBytes()` は毎回独立したコピーを返す。ホストが任意に作ったオブジェクトを真正と判定する公開機能はない。強制経路は保護処理が返した結果だけを使う。
- **INV-16**　[詳細・一覧・更新応答の共通処理](../../packages/enforcement/src/dlp.ts)は検査器に文字列を一つずつ渡す。未完了の検査を検査不要に切り替えない。検査中断、拒否理由、予算、証跡と最終確認を維持する。更新後の応答を止める処理と、Ticketが確定前の検査失敗で取引を取り消す処理を区別する。
- **配布**　`draftRead`、`sealDraft`、`ReadDraft` と下書き関連型をパッケージの公開入口から除いた。パッケージ内の[単体試験](../../packages/protector-json/test/draft.test.mjs)は内部の途中状態も確認する。[利用側](../../test/consumer/app.mjs)では公開名、内部パスと `./testing` の拒否、検査成功時のバイト一致、失敗時の応答なし、[型の解決](../../test/consumer/app.ts)を確認した。Gatewayの経路登録の整理はV2-18。

## 構造化読取で残る判断

[合成Contactの期待例](../../test/contracts/v2-16-structure.test.mjs)は実際の契約生成、catalog・ポリシーのコンパイル、CASLによる項目認可、内部・公開Schemaの検査を使う。親や非開示項目の許可を登録できないことを確認した。要素ごとの投影、部分マスク、検査範囲、最後の要素での拒否は試験用の期待モデルである。製品の構造化読取は未実装。

[マスクの期待値7件](../../test/contracts/v2-16-masks.json)を旧 `v2/` の `applyStructuredMask` と別プロセスで照合し、すべて一致した。移植後は同じ期待値をルートの保護処理で照合する。採択時には必須項目の欠落や未知キー、要素ごとの拒否と空配列、検査中の変更、検査失敗時にページを含めて部分応答がないことを製品経路で再検証する。

## 実行記録

macOS arm64、Node 26.13.0、pnpm 12.23.0。ルートのlockfileのSHA-256は `c0a56885e55ef7049e170bc0552808f83f41d439d7e48caebbeed61b621759b7`。合成データのみ使用。ステージした内容から `git archive` で `v2/` を除いた一時コピーを作成し、`pnpm install --offline --ignore-scripts --frozen-lockfile` 後にルートを確認した。

| ルートの検証 | 結果 |
|---|---|
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test` | 型、再生成、依存境界、863件合格、省略0。提案の期待例4件を含む |
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test:postgres` | 一時PostgreSQL 17.12で165件合格、省略0 |
| `pnpm run package:check` | 14 tarball、利用側の型・実行、26 bundle合格 |
| `node scripts/fault-injection.mjs I3-04d --allow-dirty --only DLP` と `--only 保護の失敗` | 検証用コピーで変更前の試験が成功し、検査省略、拒否無視、予算の分割、検査器の確認漏れ、保護失敗の無視を5件中5件検出 |
| `pnpm run bench` | 既存予算に3回とも合格 |
| `pnpm run bench:dlp` | 既存の検査器・一覧・期限・メモリ予算に3回とも合格 |

両workspaceを用意した作業ツリーでは[V2-12のWeb試験](V2-12-web-smoke.md)でNodeとworkerdの実行を確認した。`integration/ticket/` の `build.sh`、`live.sh`、`live-list.sh`、`live-write.sh` で生成物の一致、ローカルの実Presidioで検出と停止、一覧2件目の拒否、更新の取消・再送を確認した。凍結仕様29件のハッシュが一致した。

旧 `v2/` はNode 22.12.0で `pnpm run typecheck`、`pnpm run test:unit`（集計上123件合格、省略1件）、`pnpm run package:check`（Node・workerd）に合格。`AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000 node --import tsx scripts/with-fixtures.ts test:live test:gate` は一時PostgreSQL 16と実Presidioでlive 24件・gate 7件とも省略0で合格した。旧言語別の観測では日本語人名の合成例が本文と配列内の各10件すべてで原文のまま残った。検査処理の成功だけでは日本語の検出精度を保証できない。

Week 6の判定と追加の性能追求の保留は維持する。GitHub Actions、独立レビュー、実ホスト観測、公開は未実施。
