# RV-01 再確認（2回目）

## 1. 実行したこと（コマンドと結果）

- 対象 commit: `31105f9`（親 `6896272` との差分 `git diff 6896272 31105f9`: 13 ファイル、+290 / -68 行。`cc1c324..31105f9` 全体: 20 ファイル、+700 / -62 行）
- 環境: Node `v26.13.0` / pnpm `12.23.0`（darwin / arm64）
- 実行したコマンドと結果:
  - `git log -n 5 --stat`、`git diff --stat 6896272 31105f9`、`git diff --stat cc1c324 31105f9`: HEAD が `31105f9`、親が `6896272`、その親が `cc1c324` であることを確認
  - `git diff --check 6896272 31105f9`: 問題なし（exit 0）
  - `pnpm run typecheck && pnpm run check:generated && pnpm run check:boundaries`: すべて pass（`tsc -b`、契約型抽出・typetest、生成 validator 一致、13 パッケージの境界検査 `boundaries ok`）
  - `node --test "packages/*/test/**/*.test.mjs" "examples/*/test/**/*.test.mjs" "test/**/*.test.mjs"`: **742 / 742 pass**（fail 0、cancelled 0、skipped 0、todo 0、約 22 秒。`RV-01-write-oracles.md` の記載 742 件と一致。`test/scripts/fault-injection.test.mjs` により全 26 欠陥一覧の現行コードへの適用可能性も確認）
    - 注: loopback 接続および子プロセス起動を要するため、`node --test` のみ loopback 許可下で実行した。
  - `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256`: **29 / 29 OK**
  - 反例・回帰の検証スクリプト（`node --input-type=module -e` による単体 `writeRoute` 実行および実 loopback HTTP＋SQLite 実行、clone 内にファイル未作成）:
    - 単体 `writeRoute`（`ALL_IN_MEMORY_CHECKS_OK`）: `confirm` 省略時の 1 回終了（`validate`・`version_conflict`・`invalid`・`inputDlp` で 2 回目の `prepare`/`inputDlp`/`commit` が走らないこと、一方 `stale`・`denied` は 2 回目を維持すること、`validate` 拒否後の遅延 `prior()` 再生）、`validate` 拒否中の行 `restricted` 化→404、方針切替えで項目許可→`expectedVersion` 不一致 409、`prepare(2)` が `undefined`→404、2 回目のみ `confirm` 省略→404、未確認 `validate` 拒否後の遅延 `prior()` 再生・`operation_conflict`（409）
    - 実 loopback HTTP＋SQLite（`ALL_LOOPBACK_CHECKS_OK`、Gateway `/v1/tickets/:id` と旧入口 `/v1/direct-tickets/:id` の双方で `hostAuthorization`＋入出力 DLP 併用）: 隠し行 `t-hidden`（version 5、GET 404）に対する `validate` 全 5 誤り種別・`expectedVersion` 列挙（1/4/5/6/99、正常 patch と規則違反 patch）・入力 DLP 拒否、1 回の同時更新を挟む `validate` 拒否（双方で 400）、2 連続の同時更新を挟む `validate` 拒否・`version_conflict`（双方で 404）、1 回目 `stale`＋2 回目同時更新（404）、`validate` 決め直し中の方針撤回・`restricted` 化・主体無効化・`hostAuthorization` 拒否切替え（すべて 404）、並列 4 要求の同一 `operationId`（1 回のみ確定、全 200 同一 receipt）と `operation_conflict` の対称性
  - 終了時 `git status --short && git rev-parse --short HEAD`: clean、`31105f9` を確認

## 2. N-01・N-02・N-03 の判定

### N-01（同時更新時の `validate` 400 / 連続競合時 404 の挙動と限界の明記）: **解消**

- **根拠（コード・実行）:**
  - `packages/facade/src/write.ts:484-486` および `examples/reference-host/src/host.mjs:1126-1128` にて、`r.stage === 'validate'` で `stillStands` / `disclosableNow` が `false` を返した場合、1 回目（かつ `writeRoute` では `s.confirm !== undefined`）は `continue` で `prepare(2)` / `refreshSession` から決め直すように改められた。
  - 単体試験（`packages/facade/test/write.test.mjs:333-345`）、旧入口の結合試験（`examples/reference-host/test/write.test.mjs:657-688` の `w-vrace`）、および今回の loopback HTTP＋SQLite 実行により、Gateway・旧入口の双方で「`load`〜`confirm` 間に正当な同時更新が 1 回入った場合の `validate` 拒否」が `400 bad_request`（2 回実行、commit 0 回）に戻ることを確認した。
  - 残した限界（2 回目の答えの前にも行が変わった場合: 2 連続の同時更新、または 1 回目 `stale`＋2 回目の行変更は正当な要求でも 404 になること）は、以下の各文書に一貫して正確に書かれている。
    - `docs/measurements/RV-01-write-oracles.md:51, 144, 155`（§3.1 の「限界」、§7、§8。GET で読み直すことおよび release note 記載も明記）
    - `docs/adr/ADR-060-composed-routes-and-upstream.md:172`（「RV-01で改めたこと」）
    - `packages/facade/src/write.ts:20-22, 51-54`
  - 実行でも、2 連続の同時更新（`validate`・`version_conflict` 双方）と 1 回目 `stale`＋2 回目同時更新がいずれも文書どおり 404 となることを確認した。

### N-02（`WriteSetup.confirm` 省略時の無駄な 2 回目実行・影響明記・consumer 例の追随）: **解消**

- **根拠（コード・実行）:**
  - `packages/facade/src/write.ts:471, 485` で、`version_conflict`・`invalid` と `validate` 拒否の決め直し条件に `s.confirm !== undefined` が加えられた。
  - `packages/facade/test/write.test.mjs:321, 359` および今回の単体検証により、`confirm` 未設定時に `validate`・`version_conflict`・`invalid`（および `inputDlp`）はいずれも 1 回目の実行だけで 404 に閉じ、無駄な 2 回目の `prepare`/`load`/`inputDlp`/`commit` が走らないことを確認した。一方で、`stale`・`denied` の決め直し（`write.ts:462`）と `validate` 拒否後の遅延 `prior()` 再生（`write.ts:496-498`）は維持されている。
  - consumer 例の `test/consumer/app.mjs:350-351, 362` と `test/consumer/gateway.ts:121-122, 138` に `confirm` と RV-01 の注記が追加され、`packages/facade/dist/write.d.ts:86`（`FinalCheckContext -> Awaitable<boolean>`）および `packages/enforcement/dist/{common,lifecycle}.d.ts` の型定義とも整合していることを確認した。
  - `packages/facade/src/write.ts:32, 38, 48-49, 150-156`、`docs/adr/ADR-060-composed-routes-and-upstream.md:171`、`docs/measurements/RV-01-write-oracles.md:32, 47, 141-142, 156` に、DLP の有無によらず `confirm` がなければ 400・409 は決め直さず 404 となる旨と release note 記載が明記されている。

### N-03（欠陥一覧・試験・コメント・ADR-040 の抜けとずれ）: **解消**

- **根拠（コード・静的分析）:**
  - `scripts/faults/G1-03d.mjs:74`: `取引の再確認で項目を確かめない` の `equivalent` 根拠が RV-01 後の順序（認可が先だが、行変更は DB トリガで version が進み手順 4 `conflict`→`confirm`/`disclosableNow` で再決定となるため HTTP 応答は同一、ただし version 変化行で `txShadow.accesskit` は変わり得る）へ正確に書き改められた。全ケース（`attempt 2` や `host === 'deny'` を含む）で HTTP 応答の同値性が成り立つことも確認した。また `G1-03d.mjs:55` の置換元も `write.ts:486` に合わせて更新されている。
  - `scripts/faults/RV-01.mjs`（22 件）: N-01・N-02 の直しと前回の抜けに対し、7 件（#5〜#7: facade の `validate` 決め直しと `confirm` 省略時 1 回終了、#10〜#12: 旧入口の衝突決め直し・2 回目 404・`validate` 決め直し、#21: PostgreSQL の `expectedVersion` 比較除去）が追加され、#1 の置換も型絞り込みを避ける形に更新された。`test/scripts/fault-injection.test.mjs` で全 22 件の適用可能性を確認し、各欠陥が対応する試験（`packages/facade/test/write.test.mjs`、`examples/reference-host/test/{write,shadow,gateway-write}.test.mjs`、`packages/plan-kysely/test/toctou.pg.mjs`）のアサーションを実際に破ることを静的に照合した。
  - `examples/reference-host/test/write.test.mjs:657-688`: 旧入口（`/v1/direct-tickets/`）での 1 回同時更新→決め直し→`409 version_conflict`（`w-race-direct`）および `validate` 拒否→決め直し→`400 bad_request`（`w-vrace`）の試験が追加され、pass を確認した。
  - `packages/facade/src/write.ts:19-22, 102, 160` および `docs/adr/ADR-040-reference-host-update-transaction.md:69` の説明・注記が RV-01 後の仕様に整合した（軽微な記録・コメントの残りは後述 `M-01`）。

## 3. R-01・R-02 の判定

### R-01（`validate` 拒否による存在オラクル）: **解消のまま**

- `validate` 拒否の決め直し（最大 1 回、合計 2 回）を追加しても、2 回目の `400` 返却には引き続き `stillStands` / `disclosableNow` が厳密に `true` であることが必要であり、確認できなければ `404 not_found` に閉じる（`packages/facade/src/write.ts:484-486`、`examples/reference-host/src/host.mjs:1126-1128`）。
- 実 loopback HTTP＋SQLite（Gateway・旧入口、`hostAuthorization`＋入出力 DLP 併用）で、以下を確認した。
  - 隠し行 `t-hidden`（version 5、GET 404）と不存在行 `t-none` は、`validateWrite` 全 5 誤り種別（`{}`、`{ unknown: 'x' }`、`{ internalNote: 'x' }`、`{ title: 123 }`、`{ title: '\uD800' }`）および入力 DLP 拒否ですべて `404 not_found`（許可行 `t-open` は `400`）。
  - `validate` 拒否の決め直し中に「方針から `update` grant 撤回」「行の `restricted = 1` 化」「主体の `active = false` 化」「`hostAuthorization` の `deny` 切替え」が起きた場合も、Gateway・旧入口の双方ですべて `404 not_found`（400 や 401 にならない）。
  - 決め直し中に方針変更で当該項目が許可されるようになった場合でも、`commit` 側の `expectedVersion` 比較が効き、古い `expectedVersion` で誤って確定しない（`409 version_conflict`）。

### R-02（`expectedVersion`・行 version 比較が権限より先で version 列挙できる問題）: **解消のまま**

- 取引実装（`examples/reference-host/src/write.mjs:148-168`、`packages/plan-kysely/test/pg-host.mjs:281-305`）は `6896272` から変更されておらず、「受領 → epoch → 行（なければ `denied`）→ 権限 → version / `expectedVersion` 比較 → 業務規則」の順序が維持されている。
- `writeRoute`・旧入口とも、権限より先に `conflict`/`invalid` を返す取引に対して `stillStands` / `disclosableNow` を要求し、未確認時は 1 回決め直し（`confirm` 省略時は即座）ののち `404` に閉じる。
- 実 loopback HTTP＋SQLite（Gateway・旧入口）で、隠し行 `t-hidden`（version 5）への `expectedVersion` 列挙（`1`・`4`・`5`・`6`・`99`、正常 patch・規則違反 patch の双方）がすべて `404 not_found` となり、許可行 `t-open` は `409` / `400` を維持することを確認した。
- 併せて、決め直し回数の上限（最大 2 回、確定または `commit_unknown` 後は再実行なし）、並列 4 要求の同一 `operationId` の 1 回確定（ADR-041）、`operation_conflict` の対称性、遅延 `prior()` 再生、および `visible()`→`finalCheck()` の順序（INV-11）がいずれも維持されていることを確認した。

## 4. 新しい指摘

P0〜P2 の新しい指摘はありません。文書・コメントの軽微な食い違いが 1 件（P3）あります。

### M-01 | P3 | `RV-01-write-oracles.md` §8 の追加欠陥番号の誤記と、周辺記述の小さなずれ

- **場所:**
  - `docs/measurements/RV-01-write-oracles.md:157`（および `93`）
  - `examples/reference-host/src/host.mjs:687`
- **内容:**
  1. `docs/measurements/RV-01-write-oracles.md:157`（§8 の N-03 の直し欄）に「`欠陥を7件足した（§5の16〜22）`」とあるが、§5 の表（同 99〜121 行）で §8 の直しにより追加された 7 件は **§5 の 5〜7・10〜12・21** である（同 124 行の「`5〜7・10〜12・21の7件を足した`」と矛盾しており、16〜20・22 の 6 件は `6896272` の時点で既に存在した欠陥）。
  2. 同 93 行の「`G1-03d（置換の元の文を2件改め、§8の直しの後にもう1件改めた）`」は、実際には計 3 件ではなく 2 件のうち 1 件（`validateの拒否を404にする`）を §8 で再更新し、別途同値 1 件の理由文を書き改めたものであるため、件数が紛らわしい（同 28 行は正しく 2 件と書かれている）。
  3. `examples/reference-host/src/host.mjs:687` の `prepareWrite` のコメントが「`The second attempt (after a transaction that found the decision stale or denied)`」のままで、未確認の `validate`・`version_conflict`・`invalid` による 2 回目が抜けたままになっている。
- **再現か根拠:**
  `git diff 6896272 31105f9 -- scripts/faults/RV-01.mjs`、`git diff cc1c324 31105f9 -- scripts/faults/G1-03d.mjs`、`docs/measurements/RV-01-write-oracles.md:28, 93, 99-124, 157`、`examples/reference-host/src/host.mjs:687` の照合による。
- **直し方の案:**
  - `docs/measurements/RV-01-write-oracles.md:157` の「`（§5の16〜22）`」を「`（§5の5〜7・10〜12・21）`」に、93 行を「`置換の元の文を2件改め、§8でうち1件を再更新・同値1件の理由を改めた`」等に修正する。
  - `examples/reference-host/src/host.mjs:687` のコメントを `packages/facade/src/write.ts:102` に合わせて更新する。

## 5. 確かめなかった範囲

- **PostgreSQL 結合試験（`pnpm run test:postgres`、`packages/plan-kysely/test/toctou.pg.mjs` 等）:** 指示により未実行。`packages/plan-kysely/test/pg-host.mjs`、`toctou.pg.mjs`、`scripts/faults/RV-01.mjs`（#18〜#22）の静的照合のみ行った。
- **欠陥注入ランナー（`scripts/fault-injection.mjs` の実行による `RV-01`・`G1-03d`・`I3-03a` の実検出確認）:** 指示により未実行。`test/scripts/fault-injection.test.mjs` による全 26 一覧の適用確認（pass）と、各欠陥と対応試験の静的分析のみ行った。
- **配布検査（`pnpm run package:check` による tarball 生成および `test/consumer/{app.mjs,gateway.ts}` の隔離実行・型検査）:** 未実行。`test/consumer/app.mjs`・`test/consumer/gateway.ts` の差分は、ビルド済み宣言ファイル（`packages/facade/dist/write.d.ts`、`packages/enforcement/dist/{common,lifecycle}.d.ts`）との静的照合で確認した。
- **RV-01 の差分外の領域:** R-03〜R-14 に係る別デルタ領域や `test:retraced`・`eval:dlp`・ベンチマーク等は今回の対象外とした。
