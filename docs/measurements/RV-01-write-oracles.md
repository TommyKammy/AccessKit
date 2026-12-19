# RV-01 | 書込みの答えが、見えない行の存在とversionを告げない（DOC-17 R-01・R-02）

- 実施日: 2026-12-19〜20 JST（§8・§9の再確認と、その指摘の直しを含む）
- ブランチ: `fix/rv-01-write-oracles`（main `cc1c324`の上）
- 位置付け: [DOC-17](DOC-17-review-findings.md) §5.1の決定の、P1の直しの1つめ（R-01・R-02）。直しの後、独立レビューのレビュアーに差分を見てもらう（DOC-16 §4.1の4）
- 関係: ADR-060 §3と「RV-01で改めたこと」、ADR-040（取引の中の再検証）、ADR-045（ホストの認可とのAND）、06 S05、INV-11・INV-14
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Docker Engine 28.4.0、PostgreSQL 17（digest固定）

## 1. 問題

独立レビュー（[報告](../review/v0.1-independent-review-report.md)）のR-01・R-02。DOC-17 §3.1で再現した。

- **R-01:** PATCHのvalidateの拒否が、決定がまだ立つかを確かめずに400を返した（facadeの`writeRoute`と、参照ホストの旧入口）。AccessKitは許し、ホストの認可は拒む行（GETは404）に外れた項目を送ると400、ない行は404で、行があることが分かった。
- **R-02:** 書込みの取引（参照ホストの`write.mjs`、PostgreSQLの参照`pg-host.mjs`）が、epochと権限より先に`expectedVersion`を比べた。同じ行に`expectedVersion`を変えて送ると、違うものは409、正しいものだけ404になり、見えない行のversionを数え上げられた。facadeは`version_conflict`を、`visible()`も`confirm`も聞かずに409にしていた。

## 2. 変更範囲

| ファイル | 中身 |
|---|---|
| `packages/facade/src/write.ts` | validateの拒否、取引の`version_conflict`・`invalid`は、`confirm`がちょうど`true`のときだけ400・409・400。確かめられなければ1回目は決め直し、2回目は404。`confirm`のないsetupでは決め直さずに404。冒頭の答えの表、`confirm`・`attempt`・`WriteRun`の説明 |
| `examples/reference-host/src/host.mjs` | 旧入口のPATCH: validateの拒否と、取引の`conflict`・`invalid`を、`disclosableNow`（入力のDLPと同じ確認）で決める。確かめられなければ1回目は決め直し、2回目は404 |
| `examples/reference-host/src/write.mjs` | 取引の順を「受領 → epoch → 行（なければ`denied`）→ 権限 → versionの比較 → 業務の規則」に改めた |
| `packages/plan-kysely/test/pg-host.mjs` | PostgreSQLの参照の取引を、同じ順に改めた |
| `packages/facade/test/write.test.mjs` | 試験2件を追加、既存の2件のsetupに`confirm` |
| `test/consumer/app.mjs`、`test/consumer/gateway.ts` | `writeRoute`の例に`confirm`（§8、N-02） |
| `examples/reference-host/test/shadow.test.mjs`、`gateway-write.test.mjs`、`write.test.mjs` | 試験5件（§4） |
| `packages/plan-kysely/test/toctou.pg.mjs` | 試験1件（§4） |
| `scripts/faults/RV-01.mjs`（新規）、`scripts/faults/G1-03d.mjs`、`scripts/faults/I3-03a.mjs`、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（§5）。G1-03dの2件とI3-03aの1件は、置換の元の文を新しいコードに合わせた（同じ欠陥）。G1-03dの同値の1件の理由を、新しい順に合わせて書き改めた（§8、N-03） |
| `docs/adr/ADR-060-composed-routes-and-upstream.md`、`docs/adr/ADR-040-reference-host-update-transaction.md`、`docs/adr/README.md` | ADR-060の「RV-01で改めたこと」、ADR-040の取引の順の注記、060の行の証跡 |
| `docs/review/RV-01-recheck-report.md`、`docs/review/RV-01-recheck-2-report.md`（新規） | レビュアーの再確認の報告（§8・§9）。受け取ったまま |

契約（contracts/11）、statusの集合、公開の型は変えていない。`WriteSetup.confirm`は今までどおり省略できる（DOC-17 §4.2のR-12の2: release noteに書く）。省略すれば、validateの拒否・`version_conflict`・`invalid`はいつも404になる（DLPの有無によらない。決め直さない）。

## 3. 実装

### 3.1 facadeの`writeRoute`

答えの表のうち、資源があることを告げる答えは、どれもホストの`confirm`（「書込みの決定は、ホストの認可を含めて今も立つか」）がちょうど`true`のときだけにした。

| 結果 | 前 | 後 |
|---|---|---|
| validateの拒否 | 400 | 確かめられれば400。確かめられなければ決め直し、2回目も同じなら404 |
| 取引の`version_conflict` | 409 | 確かめられれば409。確かめられなければ決め直し、2回目も同じなら404 |
| 取引の`invalid`（ホストの規則） | 400 | 同上（400） |
| 上の3つで、setupに`confirm`がない | 400・409 | 決め直さずに404 |
| 入力のDLPの拒否・動かなかったDLP | 確かめられれば400・503、他は404 | 変えていない |
| `operation_conflict` | `visible()`なら409 | 変えていない（受領を見せてよいかの問い） |

- **`confirm`を使う理由:** `visible()`は「主体の受領を今見せてよいか」で、行への権限を問わない。`confirm`は決定の`policyRef`・`accessEpoch`・`resourceVersion`を受け、行を読み直してホストの認可まで確かめる（参照ホストの`disclosableNow`）。
- **決め直す理由:** 決定（`load`）と取引の間に行が変われば、`confirm`は決定のversionと今の行のversionの違いで`false`を返す。その場合に404を返すと、ふつうの同時更新の409が404になる。`denied`と同じく`prepare`から決め直せば、今の行で決め、そこでの衝突は確かめられて409になる（facadeの試験「the row changed between the decision and the transaction」）。
- **限界:** 決め直すのは1回だけである。2回目の答えの前にも行が変わったとき（同時更新が重なった、1回目が`stale`で2回目に行が変わった）は、正当な要求でも404になる（fail closed。§8のN-01）。
- 400・404の後に操作をもう1度探す（同じ操作が先に確定していれば再生）のは、今までどおり。

### 3.2 参照ホストの取引

`write.mjs`（SQLite）と`pg-host.mjs`（PostgreSQL）の取引の中の順。

| 段 | 前 | 後 |
|---|---|---|
| 0 | 受領（同じ操作） | 受領（同じ操作） |
| 1 | `expectedVersion`と決定のversion（違えば`conflict`） | epoch（違えば`stale`） |
| 2 | epoch | 行（なければ`denied`） |
| 3 | 行と決定のversion（なければ・違えば`conflict`） | 権限（ホストの認可。拒めば`denied`） |
| 4 | 権限 | 行のversionと`expectedVersion`が、どちらも決定のversion（違えば`conflict`） |
| 5 | 業務の規則（`invalid`） | 業務の規則（`invalid`） |

- 受領を最初に見るのは変えていない（同じ操作の2つの実行が確定するのは多くて1回。自分の操作が確定したversionを読んだ実行は、衝突でなく受領で答える。PR #23のレビュー）。
- 権限は、決定のversionでなく今の行で確かめる。今の行で許されてversionが違えば`conflict`（facadeでは`confirm`で確かめて409）、許されなければ`denied`（決め直して404）。
- 行がないときは`conflict`から`denied`にした（決定の後に消えた行は、決め直して404）。

## 4. 試験

| 試験 | 確かめること |
|---|---|
| facade「RV-01 (DOC-17 R-01): a validation refusal is 400 only when confirm…」 | validateの拒否は、`confirm`が`true`なら400。`false`・`'true'`・例外なら2回の実行の後に404、`confirm`がなければ1回で404（例外の文は答えに出ない）。`confirm`は決定のversion・epoch・`policyRef`と要求のsignalで呼ばれる。決定の後に行が変わったとき（version 7、次に9）は、2回目に確かめられて400。2回とも変われば404。404でも、同じ操作が先に確定していれば再生 |
| facade「RV-01 (DOC-17 R-02): version_conflict (409) and invalid (400) only when confirmed…」 | 確かめられない`version_conflict`・`invalid`は、2回の実行（`attempt` 1・2）の後に404。`confirm`がなければ、取引は1回だけで404。決定の後に行が変わったとき（1回目はversion 7、2回目は9）は、2回目に確かめられて409・400 |
| 参照ホスト（旧入口、Project）「RV-01 … as on no row」 | AccessKitは許しホストは拒む`p-04`で、外れた項目・許されない項目は404（ない行と同じ）。`expectedVersion`が0・1・2・99のどれでも404（正しい1も）。両方が許す`p-01`では400と409のまま。行と監査のイベントは変わらない |
| 参照ホスト（旧入口、Project）「RV-01: a transaction that compares versions before the permission still tells nothing…」 | 権限より先に`conflict`・`invalid`を返す取引（他のホストの取引の形）でも、`p-04`は2回の実行の後に404、`p-01`は409・400。旧入口の`disclosableNow`の確認を試す（参照ホストの取引の順を直したので、その取引ではこの確認に届かない） |
| 参照ホスト（Gatewayと旧入口、チケット）「RV-01 … on both entries」 | チケットにホストの認可を付け（`u-agent`の`t-2`を拒む）、Gatewayの`writeRoute`と旧入口の両方で、上と同じ答え |
| 参照ホスト（旧入口、チケット）「RV-01 (N-01, N-03): on the node:http entry, a row changed after the decision is decided once more…」 | 旧入口で、決定と取引の間に他の更新が1回入れば、決め直して409（2つの実行がどちらも`conflict`）。`load`と確認の間に他の更新が1回入れば、validateの拒否も決め直して400 |
| 参照ホスト（SQLiteの取引）「RV-01 (DOC-17 R-02): the transaction checks the epoch…」 | 権限が拒めば、`expectedVersion`の違い・行の変化・規則違反があっても`denied`。行がなければ`denied`。epochが古ければ`stale`。許されれば`conflict`、その後に`invalid` |
| PostgreSQL（`toctou.pg.mjs`）「RV-01 (DOC-17 R-02): the epoch, the row and the permission…」 | PostgreSQLの参照の取引で同じ |

`pnpm test`は742件（G1-03eの735件に、facade 2件・参照ホスト5件を足した）。`pnpm run test:postgres`は91件（90件に`toctou.pg.mjs`の1件）。

## 5. 欠陥注入

`node scripts/fault-injection.mjs <ID> --allow-dirty --json <file>`。各一覧のbaselineはpassした。

| 一覧 | 結果 |
|---|---|
| RV-01（新規、22件。段: build・facade.test・host.test・toctou.pg） | 22/22を検出 |
| G1-03d（置換の元の文を2件改めた。§8の直しの後に、そのうち1件をもう1度改め、同値の1件の理由を書き改めた） | 同値でない34件すべてを検出、同値3件（G1-03eの再実行と同じ。§8の直しの後にも流し直した） |
| I3-03a（置換の元の文を1件改めた） | 同値でない12件すべてを検出、同値1件（同上） |

RV-01の各欠陥と、検出した段。

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | validateの拒否でconfirmを聞かずに400にする | 検出（facade.test） |
| 2 | version_conflictとinvalidでconfirmを聞かない | 検出（facade.test） |
| 3 | 確かめられない衝突を決め直さずに404にする | 検出（facade.test） |
| 4 | 2回目も確かめられない衝突を409にする | 検出（facade.test） |
| 5 | 確かめられないvalidateの拒否を決め直さない | 検出（facade.test） |
| 6 | confirmがなくてもvalidateの拒否を決め直す | 検出（facade.test） |
| 7 | confirmがなくても衝突を決め直す | 検出（facade.test） |
| 8 | 旧入口のvalidateの拒否をdisclosableNowなしで400にする | 検出（host.test） |
| 9 | 旧入口のconflictとinvalidをdisclosableNowなしで答える | 検出（host.test） |
| 10 | 旧入口の確かめられない衝突を決め直さずに404にする | 検出（host.test） |
| 11 | 旧入口の2回目も確かめられない衝突を答える | 検出（host.test） |
| 12 | 旧入口の確かめられないvalidateの拒否を決め直さない | 検出（host.test） |
| 13 | SQLite: expectedVersionを権限より先に比べる | 検出（host.test） |
| 14 | SQLite: 行のversionを権限より先に比べる | 検出（host.test） |
| 15 | SQLite: 行がなければconflictにする | 検出（host.test） |
| 16 | SQLite: 規則を権限より先に確かめる | 検出（host.test） |
| 17 | SQLite: expectedVersionを比べない | 検出（host.test） |
| 18 | PostgreSQL: expectedVersionを権限より先に比べる | 検出（toctou.pg） |
| 19 | PostgreSQL: 行のversionを権限より先に比べる | 検出（toctou.pg） |
| 20 | PostgreSQL: 行がなければconflictにする | 検出（toctou.pg） |
| 21 | PostgreSQL: expectedVersionを比べない | 検出（toctou.pg） |
| 22 | PostgreSQL: 規則を権限より先に確かめる | 検出（toctou.pg） |

- 最初の実行（15件）では9（旧入口の`conflict`・`invalid`の確認）を見逃した。参照ホストの取引の順を直したので、旧入口が`conflict`を受けるのは、ホストが許す行だけになっていた。権限より先に`conflict`・`invalid`を返す取引で旧入口を試す試験（§4）を足し、15/15になった。
- §8の再確認の後、5〜7・10〜12・21の7件を足した（N-01・N-02の直しと、N-03の抜け）。1の置換は、直したコードに合わせた（型の絞り込みを避けるキャスト）。

## 6. 確かめたこと

| コマンド | 結果 |
|---|---|
| `pnpm test` | 742/742 pass |
| `pnpm run package:check` | pass（consumerの例の`confirm`を含む） |
| `pnpm run test:postgres` | 91/91 pass |
| 欠陥注入 RV-01・G1-03d・I3-03a | §5 |
| `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256` | 29件OK |
| `git diff --check` | 問題なし |

- DOC-17のR-01・R-02の再現（scratchpadのscript）と同じ要求を、参照ホストの試験（§4）にした。直す前のコードでは、そこでの答えは400・409だった（DOC-17 §3.1）。

## 7. 安全上の残余リスク

- `confirm`はホストの関数である。ホストが`confirm`で自分の認可を確かめなければ（いつも`true`を返すなど）、400・409は今までどおり存在を告げる。`writeRoute`の文書と、release noteの「誤りやすい使い方」に書く（DOC-17 §4.2のR-12の2）。
- 取引の順は、参照ホストの取引（SQLite・PostgreSQLの参照）で直した。他のホストの取引が権限より先にversionを比べても、facadeの`confirm`が404にする。`confirm`もなければ、400・409は答えない（404）。
- 決め直しは、validateの拒否・`version_conflict`・`invalid`の確かめられない場合にも起きる。取引は2回呼ばれ得る（受領と行のロックで、確定は多くて1回）。
- 同時更新が重なったときの404（§3.1の限界、§8のN-01）。クライアントは404を「ない」と区別できないので、GETで読み直す。release noteに書く。

## 8. レビュアーの再確認（1回目、2026-12-20）

DOC-16 §4.1の4により、独立レビューと同じレビュアー（Antigravity CLI 1.6.0、`gemini-4-neon-xhigh`、effort xhigh、同じ許可・禁止の一覧）に、commit `6896272`のcloneで`git diff cc1c324 6896272`を見てもらった。報告は[`docs/review/RV-01-recheck-report.md`](../review/RV-01-recheck-report.md)（受け取ったまま）。終わった後、cloneは変わっていなかった（`git status --porcelain`は空、HEADは`6896272`、remoteなし）。

- **判定:** R-01・R-02とも「解消」。レビュアーは、旧入口のProject、Gatewayと旧入口のチケット（ホストの認可と入出力のDLPを付けた）で、validateのすべての失敗の種類と`expectedVersion` 1・4・5・6・99を送り、ホストが拒む行ではどれも404（ない行と同じ）、両方が許す行では400・409のままであることを、自分のscriptで確かめた。行の削除、同じ`operationId`の4並列（確定は1回）、`operation_conflict`、最終の検査の順も確かめた。試験は741/741、MANIFESTは29/29。
- **新しい指摘と、このdeltaでの直し（2026-12-20、POの指示「RV-01で直す」）:**

| ID | 重要度 | 指摘 | 直し |
|---|---|---|---|
| N-01 | P2 | 正当な行への同時更新で、400・409が404になる。validateの拒否は決め直さないので1回の更新で404。衝突は、2回続けて更新が入るか、`stale`の後に1回入ると404 | validateの拒否も、確かめられなければ1回目は決め直す（facadeと旧入口）。2回目の答えの前にも行が変わったときの404は、fail closedの代償として残し、§3.1・§7、ADR-060に書いた（release noteにも書く） |
| N-02 | P2 | `confirm`のないホストでは、DLPを使わなくても400・409がいつも404になる。さらに`confirm`がないのに決め直し、取引を2回呼んでいた。consumerの例が`confirm`を渡していない | `confirm`がなければ決め直さずに404。consumerの例（`test/consumer/app.mjs`・`gateway.ts`）に`confirm`。文書に、400・409を答えるには`confirm`が要ることを書いた |
| N-03 | P3 | G1-03dの同値の1件の理由が古い順のまま。旧入口の決め直しとPostgreSQLの`expectedVersion`の欠陥が一覧にない。旧入口の同時更新→409の試験がない。facadeのコメントとADR-040が古い順のまま | G1-03dの理由を書き改めた（versionが変わった行では取引のshadowの記録が変わり得ることも）。欠陥を7件足した（§5の5〜7・10〜12・21）。旧入口の同時更新の試験（§4）。facadeの冒頭・`attempt`・`WriteRun`の説明と、ADR-040の注記 |

- 直した後の差分は、もう1度同じレビュアーに見てもらった（§9）。

## 9. レビュアーの再確認（2回目、2026-12-20）

同じレビュアー・同じ条件で、commit `31105f9`のcloneで`git diff 6896272 31105f9`を見てもらった。報告は[`docs/review/RV-01-recheck-2-report.md`](../review/RV-01-recheck-2-report.md)（受け取ったまま）。終わった後、cloneは変わっていなかった（`git status --porcelain`は空、HEADは`31105f9`、remoteなし）。

- **判定:** N-01・N-02・N-03とも「解消」。R-01・R-02は「解消のまま」。レビュアーは、Gatewayと旧入口の両方（ホストの認可と入出力のDLPを付けた）で、次を自分のscriptで確かめた。
  - 1回の同時更新を挟むvalidateの拒否は400。2回の同時更新、`stale`の後の同時更新は404（文書どおり）。
  - 決め直しの間にpolicyの撤回・行の`restricted`化・主体の無効化・ホストの認可の拒否が起きれば404。
  - `confirm`がなければ1回で404。
  - 同じ`operationId`の4並列は確定1回。
  - 試験は742/742、MANIFESTは29/29。
- **新しい指摘:** P0〜P2はなし。M-01（P3）: この記録の§8の欠陥の番号の誤り（「16〜22」→「5〜7・10〜12・21」）、§5のG1-03dの件数の書き方、参照ホストの`prepareWrite`のコメント（決め直しの理由にRV-01の分がない）。3つとも、このdeltaで直した。P3なので、DOC-16 §4.1の4により再確認は頼まない。

## 10. POの確認（2026-12-20）

POは、2回の再確認の報告（§8・§9）をもとに、R-01・R-02を**解消で確定した**（DOC-16 §4.1の4、09 §1）。DOC-17 §5.2に記録した。

## 11. 次

- RV-02（R-05: `upstreamLoad`が`STALE_CONTEXT`のまま呼ぶ）。
