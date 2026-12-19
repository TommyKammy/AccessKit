# RV-01 再確認

## 1. 実行したこと（コマンドと結果）

- 対象 commit: `6896272`（親 `cc1c324` との差分 `git diff cc1c324 6896272`: 16 ファイル、+472 / -56 行）
- 環境: Node `v26.13.0` / pnpm `12.23.0`（macOS / arm64）
- 実行したコマンドと結果:
  - `git log -n 5 --oneline && git diff --stat cc1c324 6896272`: HEAD が `6896272`、親が `cc1c324` であることを確認
  - `git diff --check cc1c324 6896272`: 問題なし（exit 0）
  - `pnpm run typecheck && pnpm run check:generated && pnpm run check:boundaries`: すべて pass（`tsc -b`、契約型抽出・typetest、生成 validator 一致、13 パッケージの境界検査 `boundaries ok`）
  - `node --test "packages/*/test/**/*.test.mjs" "examples/*/test/**/*.test.mjs" "test/**/*.test.mjs"`: **741 / 741 pass**（fail 0、cancelled 0、skipped 0、todo 0、約 22 秒。`RV-01-write-oracles.md` の記載 741 件と一致、`test/scripts/fault-injection.test.mjs` で全 26 欠陥一覧の現行コードへの適用可能性も確認）
    - 注: 最初の sandbox 内実行では loopback 接続が遮断されたため、検査系コマンドとは分けて `node --test` のみ loopback 許可下で実行した。
  - `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256`: **29 / 29 OK**
  - 反例・回帰の検証スクリプト（`node --input-type=module -e` による実 loopback HTTP・SQLite・`writeRoute` 単体実行、clone 内にファイル未作成）:
    - 前回 R-01・R-02 の反例（旧入口 `Project` `p-secret` version 5 での `validate` 全誤り種別・`expectedVersion` 列挙・規則違反、および SQLite `openTicketWriter` 直接実行での失効・`restricted` 化競合）
    - Gateway（`/v1/tickets/:id`）と旧入口（`/v1/direct-tickets/:id`）双方での `hostAuthorization`＋入出力 DLP 併用（入力 DLP 拒否、業務規則違反、`expectedVersion` 列挙、`operation_conflict` 対称性、並列同一 `operationId` の 1 回確定）
    - 旧入口での 1 回同時更新時の決め直し（409 維持）、削除済み行（`denied`・`version_conflict` とも 404）、`confirm` 省略時の挙動、連続同時更新・`validate` 中同時更新・`stale`＋同時更新の挙動（後述 N-01・N-02）
  - 終了時 `git status --short && git rev-parse --short HEAD`: clean、`6896272` を確認

## 2. R-01・R-02 の判定

### R-01（`validate` 拒否による存在オラクル）: **解消**

- **コードの位置:**
  - facade `writeRoute`: `packages/facade/src/write.ts:474, 496-504`（`r.stage === 'validate'` で `stillStands(s, r.evidence, signal)` を呼び、`confirm` が厳密に `true` のときだけ `400`、未設定・`false`・非 boolean・例外はいずれも `404`。その後の遅延 `s.prior()` 照会による再生も維持）
  - 参照ホスト Gateway 側 `prepareWrite`: `examples/reference-host/src/host.mjs:759, 854-863`（`confirm` として `disclosableNow` を渡し、行を再読込みした上で `await` を挟まず `caller.current()` の有効性・epoch・policy・行 version・`hostAuthorization` を同期検証）
  - 参照ホスト旧入口 `updateItem`: `examples/reference-host/src/host.mjs:1125`（`r.stage === 'validate'` を同じ `disclosableNow` で判定し、`true` のときだけ `400`、他は `404`）
- **試した反例:**
  - 旧入口 `Project`（`openProjectMembershipAuthorization`、`p-secret` version 5、GET は 404）に対し、`validateWrite` の全失敗種別（`{}`、`{ unknown: 'x' }`、`{ visibility: 'workspace' }`、`{ name: 123 }`、`{ name: '\uD800' }`）を送信。`p-secret` と不存在行 `p-none` はいずれも `404 not_found`、両者許可の `p-open` はすべて `400 bad_request` を確認。
  - Gateway（`/v1/tickets/t-hidden`）と旧入口（`/v1/direct-tickets/t-hidden`）の双方で `hostAuthorization`＋DLP 併用時に同様の `validate` 拒否・入力 DLP 拒否を送信し、いずれも `404 not_found`（許可行は `400`）となることを確認。
  - 単体 `writeRoute` で `confirm` が `false`・未設定・`'true'`・例外のいずれも `404`（例外文の露出なし）となることを既存・追加試験（`packages/facade/test/write.test.mjs:314-338`）と併せて確認。

### R-02（`expectedVersion`・行 version 比較が権限より先で version 列挙できる問題）: **解消**

- **コードの位置:**
  - SQLite 取引: `examples/reference-host/src/write.mjs:148-168`（順を「0: 受領 → 1: epoch（`stale`）→ 2: 行取得（なければ `denied`）→ 3: 権限（`denied`）→ 4: `String(before.version) !== version || expectedVersion !== version`（`conflict`）→ 5: 業務規則（`invalid`）→ 6: UPDATE」へ変更）
  - PostgreSQL 参照取引: `packages/plan-kysely/test/pg-host.mjs:281-305`（行ロックと受領照会の後、「3: epoch（`stale`）・行なし（`denied`）→ 4: `await authorize(principal, before)`（`denied`）→ 5: `before.version !== version || expectedVersion !== version`（`conflict`）→ 6: 業務規則（`invalid`）」へ変更。コードと `toctou.pg.mjs:247-265` を精読して確認）
  - facade `writeRoute`・参照ホスト旧入口: `packages/facade/src/write.ts:455-464`、`examples/reference-host/src/host.mjs:1104-1110`（取引が権限より先に `version_conflict`・`invalid` を返すホストでも、`stillStands` / `disclosableNow` が厳密に `true` のときだけ `409` / `400` とし、確かめられなければ 1 回目は決め直し、2 回目は `404` に閉じる）
- **試した反例:**
  - 反例 A（dual 認可）: 旧入口 `p-secret`（version 5）、Gateway `/v1/tickets/t-hidden`・旧入口 `/v1/direct-tickets/t-hidden`（version 5）に対し、正常 patch と規則違反 patch（`{ status: 'bogus' }`）の両方で `expectedVersion` を `"1"`, `"4"`, `"5"`, `"6"`, `"99"` と変えて送信。すべての版で `404 not_found` となり、実 version 5 を特定できないことを確認。許可行（`p-open`・`t-open`）では誤 version が `409 version_conflict`、現行版での規則違反が `400 bad_request` を維持。
  - 反例 B（単体 AccessKit 競合）: `openTicketWriter` 直接実行で、主体無効化（epoch 進行）＋誤 `expectedVersion: "99"` は `authorize` 未到達で `{ status: 'stale' }`、行の `restricted = 1` 化（version 進行）は `authorize` 実行後に `{ status: 'denied' }` を返すことを確認。
  - その他経路の確認:
    - **行の削除:** `load` と `commit` の間に行が消えた場合、`write.mjs`/`pg-host.mjs` の `denied`、非準拠取引の `version_conflict` いずれも 2 回目の `load` で `undefined` となり `404`（409 にならない）。
    - **同一操作の多重実行（ADR-041）:** Gateway・旧入口とも並列 4 要求の同一 `operationId` PATCH で version 増加はちょうど 1 回、全応答が同一 receipt（200）。`attempt 2` は `status === 'rejected'` のみに限られ、`committed`・`commit_unknown` 後に再実行されない。
    - **`operation_conflict`:** 既確定 `operationId` の異内容送信は判定前の `prior()` で捕捉されるため、非公開行 `t-hidden` と不存在行 `t-missing` で同じ `409 operation_conflict`（無効主体は 404）。
    - **最終確認（INV-11）:** 確定応答および再生項目の `visible()`→`finalCheck()` 順、および `disclosableNow` の行取得後同期検証は維持されている。
    - **1 回の同時更新（正当要求）:** Gateway（`write.test.mjs:641`）および旧入口（実行確認）とも、1 回目 `conflict`→`confirm` `false`→2 回目決め直し→`confirm` `true`→`409 version_conflict` となることを確認。
  - **試験と欠陥一覧の評価:** `scripts/faults/RV-01.mjs`（15 件）と改訂した `G1-03d.mjs`（2 箇所）・`I3-03a.mjs`（1 箇所）は、主要な直し（facade の `validate`/`version_conflict`/`invalid` 確認と 2 回目 404、旧入口の `disclosableNow` 確認、SQLite・PostgreSQL の権限優先順と行なし `denied`）を対応する試験で概ね縛っている（細かい抜け・コメントずれは N-03）。

## 3. 新しい指摘

### N-01 | P2 | 正当な行への同時更新が重なると、`400`（`validate`・`invalid`）・`409`（`version_conflict`）が `404 not_found` に化ける

- **場所:**
  - `packages/facade/src/write.ts:455-464, 474`
  - `examples/reference-host/src/host.mjs:1104-1110, 1125`
- **内容:**
  RV-01 では `validate`（400）・`version_conflict`（409）・`invalid`（400）のすべてを `stillStands` / `disclosableNow` で確認し、`decision.resourceVersion` と現在行の version の一致を求めるようになった。これにより、権限を保持したまま正当な行に同時更新が起きた場合、以下の経路でクライアントに **`404 not_found`** が返る。
  1. **`validate` 拒否は決め直しを行わない（1 回の同時更新で即 404）:** `load` と `confirm`（`disclosableNow`）の間に別の正当な更新（例: title 変更で version 1→2）が入ると、`confirm` が version 不一致で `false` を返し、`attempt === 1` でも再試行せずに `404 not_found` を返す。
  2. **`version_conflict`・`invalid` は 2 連続の同時更新、または 1 回目 `stale`＋2 回目 1 回の同時更新で 404:** 1 回目が `stale`（epoch 変化）で決め直した後の 2 回目で 1 回だけ同時更新が起きた場合、またはホットな行で 1 回目・2 回目とも `load`〜`confirm` 間に別更新が入った場合、2 回目の `confirm` が version 不一致で `false` を返し、`409 version_conflict` / `400 bad_request`（または 503）ではなく `404 not_found` を返す。`RV-01-write-oracles.md` §3.1・§7 および `ADR-060` にもこの制限は明記されていない。
- **再現か根拠:**
  実 loopback HTTP＋SQLite で 3 経路とも再現した。
  - `t-val-race`（許可行）への不正 field PATCH（`{ internalNote: 'x' }`）で、`load` 直後に他者が title を更新（v1→v2）すると Gateway が **`404 not_found`** を返却（期待は `400 bad_request`）。
  - `t-hot-gw`（Gateway）・`t-hot-dir`（旧入口）への正当 PATCH で各試行の取引直前に他者が title を更新すると、両入口とも **`404 not_found`** を返却（直し前は 1 回目で `409 version_conflict`）。
  - `t-stale-race`（Gateway）で 1 回目に `u-agent2` のロール追加（`stale`）、2 回目に他者の title 更新が起きると、**`404 not_found`** を返却（`txCalls = 2`）。
- **直し方の案:**
  - `validate` 拒否も `confirm` が `false` の 1 回目は決め直す（または `confirm` の戻り値を `finalCheck` と同じ `true | false | 'stale'` として、権限拒否の `false` は 404、行版・epoch 変化のみの `'stale'` は決め直しの上で 2 回目も `'stale'` なら 503 にする）ことを検討する。
  - 現行の `boolean` 契約を維持する場合は、ADR-060・release note に「同時更新が重なった場合や `validate` 検証中の行更新では、fail closed の結果として正当な要求でも 404 になり得る」制限を明記する。

---

### N-02 | P2 | `WriteSetup.confirm` 省略時の影響が非 DLP ホストまで拡大し、省略時の `version_conflict`・`invalid` で取引・入力 DLP が無駄に 2 回実行される

- **場所:**
  - `packages/facade/src/write.ts:148, 455-464, 474`
  - `test/consumer/app.mjs:351-362`
  - `test/consumer/gateway.ts:126-139`
- **内容:**
  `WriteSetup.confirm` が省略可能である点自体は前回 R-12 #2（DOC-17 §5.1 で release note 記載と決定）で既知だが、RV-01 により次の 2 点が新しく生じている。
  1. **影響範囲の拡大と consumer 例の未追随:** 直し前は `confirm` 省略の影響は `inputDlp` を使うホストに限られていたが、RV-01 以降は DLP も dual 認可も使わない通常の `writeRoute` 消費者でも、`confirm` を省略しただけで **すべての `validate`（400）・`version_conflict`（409）・`invalid`（400）が黙って `404` になる**。パッケージ検査用の消費者コード `test/consumer/app.mjs:351-362` や `test/consumer/gateway.ts:126-139`（`commit` が `{ status: 'rejected', reason: 'invalid' }` を返す例）も `confirm` を渡していない。
  2. **`confirm` 未設定でも 2 回目の `prepare`/`load`/`inputDlp`/`commit` が走る:** `packages/facade/src/write.ts:459-463` は `s.confirm === undefined` のとき `stillStands` が即 `false` を返した後、`if (attempt === 1) continue;` で必ず 2 回目の全段を実行する（`prepare(2)`、`load`、`authorize`、`validate`、必要なら `inputDlp`、そして `commit` を 2 回呼んでから 404 を返す）。
- **再現か根拠:**
  - `writeRoute` で `confirm` を省略した単体実行にて、`validate` 拒否が `404`、`version_conflict` が **`404`（かつ `commit` が 2 回実行）** になることを確認。`packages/facade/test/write.test.mjs:343-348` も `['none', undefined]` で `commits === 2` を前提としている。
- **直し方の案:**
  - `confirm` を省略可能のまま保つなら、`test/consumer/app.mjs`・`test/consumer/gateway.ts` に `confirm` を含めた推奨形を示し、release note には「DLP の有無にかかわらず `writeRoute` で 400・409 を返すには `confirm` が必須」と明記する。また、`s.confirm === undefined` のときに `version_conflict` / `invalid` で 2 回目を走らせる必要があるか（`invalid` は再試行しても同じ 404 になるため、`s.confirm === undefined` なら 1 回で 404 に閉じるか）を見直す。

---

### N-03 | P3 | 欠陥注入一覧・試験・文書コメントに小さな抜けと RV-01 後の記述ずれがある

- **場所:**
  - `scripts/faults/G1-03d.mjs:72-76`
  - `scripts/faults/RV-01.mjs:29-43`
  - `examples/reference-host/test/shadow.test.mjs:249-264`
  - `packages/facade/src/write.ts:19-20, 94, 152`
  - `docs/adr/ADR-040-reference-host-update-transaction.md:60-63`
- **内容:**
  1. **`scripts/faults/G1-03d.mjs:74` の `equivalent` 根拠が RV-01 で事実に反する記述になった:** 「取引の再確認は、同じepoch（違えばstale）・同じ行のversion（違えばconflict）…のときだけ認可に届くので」とあるが、RV-01 後は version 比較より先に認可（`authorize`）が走る。DB トリガで version 変化が保証されるため HTTP 応答自体は変わらないが、version 変化と同時に許可 field が狭まった行では `txShadow.accesskit` が `'fields'` から `'allow'` へ変わり、内部理由と `shadow_diff` の記録が変わる。
  2. **`scripts/faults/RV-01.mjs` と試験の対称性の抜け:**
     - `write.ts` には「確かめられない衝突を決め直さずに 404 にする」「2 回目も確かめられない衝突を 409 にする」（#3・#4）があるが、旧入口 `host.mjs:1108-1109` には対応する欠陥項目がなく、旧入口で正当な同時更新（`load`〜`commit` 間の行更新）が決め直しを経て `409` になる試験も存在しない（`write.test.mjs:641` の `w-race` は `/v1/tickets/` ＝Gateway 経路のみ、`shadow.test.mjs:249` は非公開行での 2 回呼出しのみ確認）。
     - SQLite には `expectedVersion` 比較を外す欠陥（#11）があるが、PostgreSQL（`pg-host.mjs:300`）には `RV-01.mjs`・`I3-03a.mjs` のどちらにも `expectedVersion !== version` 除去の欠陥項目がない（`toctou.pg.mjs:258` 自体は検証している）。
  3. **コメント・ADR の未更新箇所:** `packages/facade/src/write.ts:19-20, 94, 152` の説明が「`stale` または `denied` のときだけ 2 回目」のままで、未確認 `version_conflict` / `invalid` の決め直しが抜けており、`docs/adr/ADR-040-reference-host-update-transaction.md:60-63` も旧手順（手順 2 の version 比較が手順 3 の権限確認より先）のまま RV-01 への注記がない。
- **再現か根拠:**
  上記各ファイルの精読、および `test/scripts/fault-injection.test.mjs` の確認による。
- **直し方の案:**
  - `scripts/faults/G1-03d.mjs:74` の `equivalent` 理由を RV-01 後の順序（変更された行は必ず version が進み手順 4 と `confirm` で拒まれるため HTTP 応答は変わらない）に書き改める。
  - `scripts/faults/RV-01.mjs` に旧入口の決め直し・2 回目 404 の欠陥と PostgreSQL の `expectedVersion` 比較除去の欠陥を追加し、旧入口での正当な同時更新→409 の試験を 1 件足す。
  - `packages/facade/src/write.ts` の JSDoc・ヘッダコメントと `ADR-040` §3 の注記を整合させる。

## 4. 確かめなかった範囲

- **PostgreSQL 結合試験（`pnpm run test:postgres`、`packages/plan-kysely/test/toctou.pg.mjs`・`receipts.pg.mjs`・`interleave.pg.mjs`）:** 指示により未実行。`packages/plan-kysely/test/pg-host.mjs` および `toctou.pg.mjs`・`receipts.pg.mjs`・`interleave.pg.mjs` のコード読解のみで確認した。
- **欠陥注入ランナー（`scripts/fault-injection.mjs` の実行による `RV-01`・`G1-03d`・`I3-03a` の実検出確認）:** 指示により未実行。`test/scripts/fault-injection.test.mjs` による全 26 一覧の適用確認（pass）と、各欠陥・各試験コードの対応関係の静的分析で確認した。
- **今回の差分外の変更や他パッケージ:** RV-01 の差分（`cc1c324..6896272`）とその周辺（`packages/facade/src/write.ts`、`packages/enforcement/src/write.ts`、`packages/protector-json/src/write.ts`、`examples/reference-host/src/{host,write,directory,db,projects,host-authz,pap}.mjs`、`packages/plan-kysely/test/pg-host.mjs`、`packages/gateway/src/index.ts`、`test/consumer/*`）を対象とし、R-03〜R-14 に係る別デルタ領域（`dlp-secretlint`、`upstreamLoad`、`plan-kysely/list`、`audit`、`identity-jose` 等）や `package:check`・`test:retraced`・`eval:dlp`・ベンチマークは対象外とした。
