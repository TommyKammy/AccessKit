# V2-04〜08　要求締切と配送リースの追加修正（2026-12-21 JST）

[fa85a3eのレビュー](../review/V2-04-08-fa85a3e.md)に対する実装担当の検証記録。実装候補は `76c0b12`。変更前に新しい回帰試験を実行し、R-11は2件とも200、R-12は両方の待ち条件で`retry`となることを確認した。依存、lock、DDL、v2 workspace、凍結パックに変更はない。

[556bc34の再レビュー](../review/V2-04-08-556bc34.md)で追加したPATCHの締切条件と修正は、[R-13の記録](V2-04-08-review-fixes-4.md)にまとめた。

## R-11　詳細取得の要求締切（I03・I06、`87ea321`）

[Gateway](https://github.com/TommyKammy/AccessKit/blob/76c0b12cab283c4bea173e9e51814f71aa3cf1a2/packages/gateway/src/index.ts)に、ホストから単調時計を渡せる`monotonicNow`を追加した。既存の中断タイマーを維持し、認証開始前に決めた要求の締切をハンドラ呼出し前と応答作成後にも照合する。時計の例外、非有限値、観測値の逆行は503とする。時計のない既存の利用側は従来のタイマー動作を維持する。

[統合Ticketホスト](https://github.com/TommyKammy/AccessKit/blob/76c0b12cab283c4bea173e9e51814f71aa3cf1a2/examples/reference-host/src/ticket-detail/host.mjs)は`performance.now()`を渡す。[Facade](https://github.com/TommyKammy/AccessKit/blob/76c0b12cab283c4bea173e9e51814f71aa3cf1a2/packages/facade/src/read.ts)が同じ判定関数`deadlineExpired`を詳細取得へ渡し、[SQLite](https://github.com/TommyKammy/AccessKit/blob/76c0b12cab283c4bea173e9e51814f71aa3cf1a2/examples/reference-host/src/ticket-detail/store.mjs)では監査待ちの終了後、記録直前と許可の確定直前に再確認する。PGでも既存の`requestStatus`に同じ締切を適用する。

- [Gateway試験](https://github.com/TommyKammy/AccessKit/blob/76c0b12cab283c4bea173e9e51814f71aa3cf1a2/packages/gateway/test/gateway.test.mjs)で認証と処理の合算、期限ちょうど、期限直前、時計異常を確認。[SQLite試験](https://github.com/TommyKammy/AccessKit/blob/76c0b12cab283c4bea173e9e51814f71aa3cf1a2/examples/reference-host/test/ticket-write.test.mjs)では先行処理がキューを解放する直前に時計を進め、タイマーの実行より先に監査が始まる条件を固定した。
- 追加の実HTTP試験では、前回と同様に20件の別行PATCHを重ね、最後の追加検査を170ms同期で待たせた。20件とも200。別行GETは検査開始から5,073msで503、成功本文・ETagなし、監査は`error`1件。最後の170msを非同期にした対照でもPATCHは20件とも200、GETは5,000msで同じ拒否結果だった。
- 先行処理を4,890ms非同期で保持し、最後の210msを同期にした2回と非同期にした1回も同じ拒否結果だった。同期処理中は応答の送出自体が遅れる場合がある。5秒を過ぎた許可結果は破棄する。

## R-12　決定監査の配送前の再取得（I06、`76c0b12`）

[決定監査](https://github.com/TommyKammy/AccessKit/blob/76c0b12cab283c4bea173e9e51814f71aa3cf1a2/integration/ticket/decisions.mjs)では5秒のリースを取得した後、送信開始前に残存時間を確認する。送信期限1秒に保存用の余裕1秒を足した2秒を下限とした。不足時は、同じテナント・相関ID・直前の担当トークンが一致する場合に限り、新しいトークンと期限を一度だけ確保する。担当交代済み、または再取得後も時間が不足する場合は送信せず`retry`を返す。未送信の試行は履歴や12回の上限に算入しない。

[PG回帰試験](https://github.com/TommyKammy/AccessKit/blob/76c0b12cab283c4bea173e9e51814f71aa3cf1a2/packages/plan-kysely/test/ticket-write.pg.mjs)は管理接続のSHAREロックに対する取得待ちを`pg_locks`で確認してから試験時計を進める。後発の担当は別接続を使う。[両DBの共通試験](https://github.com/TommyKammy/AccessKit/blob/76c0b12cab283c4bea173e9e51814f71aa3cf1a2/integration/ticket/write-cases.mjs)は再取得後の残りが1.5秒なら送信しないこと、期限後の復旧、旧担当による再取得と保存の拒否を確認する。

別途、一時PG 17で実際のロック待ちを作り、別接続の後発処理を元のリース期限直後に実行した。先発の受信結果は後発処理の完了後に`delivered`とした。

| ロック待ち設定 | 送信時のリース残り | 先発送信開始から保存まで | 先発 / 後発 | 履歴 |
|---|---:|---:|---|---|
| なし | 4,989ms | 9ms | `delivered / empty` | 成功1件 |
| 4,600ms | 4,996ms | 451ms | `delivered / empty` | 成功1件 |
| 5,200ms | 4,997ms | 14ms | `delivered / empty` | 成功1件 |

3条件とも送信は1回で、1時間後の候補なし。対照として、再取得後の新しいリースが切れるまで先発の応答を約5秒保留した場合、1秒の送信期限で中断し、後発が同じイベントを再試行した。これは期限後の成功応答を採用しない動作である。

保存用の1秒は設計上の余裕で、DBの完了時間を保証しない。長い停止や送信後の保存失敗に備え、配送元間の時刻同期と受信側での`eventId`による重複排除が引き続き必要。成功outboxの処理は変更していない。

## 全体試験

macOS arm64、pnpm 12.23.0。両workspaceで`pnpm install --offline --ignore-scripts --frozen-lockfile`を使用。合成データ、ループバック、使い捨てDBに限定した。

| 対象 | 実行と結果 |
|---|---|
| ルート・Node 26.13.0 | `AK_SEED=20261203 AK_RUNS=2000`。`pnpm run test`で831件、`pnpm run test:postgres`でPG 17の149件が合格。いずれも省略0。`pnpm run package:check`の利用側も合格 |
| 統合ホスト | `bash integration/ticket/build.sh`の後、同ディレクトリの`live.sh`・`live-list.sh`・`live-write.sh`で実Presidioの詳細・一覧・更新が合格 |
| 統合前の比較 | `bash comparison/v2-04/run.sh`で19件中一致9件、差分10件。停止後3件を再現 |
| v2・Node 22.12.0 | `AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000`。`pnpm run typecheck`合格。`pnpm run test:unit`は123件合格・集計上の省略1件。`pnpm run package:check`でNode・workerd合格 |
| v2結合 | Pythonのスクリプト試験5件、`pnpm run test:startup:matrix`は5条件とも初回200。`pnpm exec tsx scripts/with-fixtures.ts test:live test:gate`でPG 16・実Presidioの結合24件とGate 7件が合格。省略0。固定58件、生成2,000件 |
| 静的確認 | `git diff --check`、凍結パック29件のSHA-256照合が合格 |

独立再レビュー、障害注入リストの全実行、GitHub Actions、外部監査受信先、実ホスト観測・切替・公開は未実施。[ADR-002](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/adr/ADR-002-pause-performance-tuning.md)に従い性能追求を保留し、Week 6の再判定は行っていない。
