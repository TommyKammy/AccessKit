# RV-01 | 書込みの答えが、見えない行の存在とversionを告げない（DOC-17 R-01・R-02）

- 実施日: 2026-12-19 JST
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
| `packages/facade/src/write.ts` | validateの拒否は、`confirm`がちょうど`true`のときだけ400（他は404）。取引の`version_conflict`・`invalid`も、`confirm`がちょうど`true`のときだけ409・400。確かめられなければ1回目は決め直し、2回目は404。冒頭の答えの表と`confirm`の説明 |
| `examples/reference-host/src/host.mjs` | 旧入口のPATCH: validateの拒否と、取引の`conflict`・`invalid`を、`disclosableNow`（入力のDLPと同じ確認）で決める。確かめられなければ決め直し、2回目は404 |
| `examples/reference-host/src/write.mjs` | 取引の順を「受領 → epoch → 行（なければ`denied`）→ 権限 → versionの比較 → 業務の規則」に改めた |
| `packages/plan-kysely/test/pg-host.mjs` | PostgreSQLの参照の取引を、同じ順に改めた |
| `packages/facade/test/write.test.mjs` | 試験2件を追加、既存の2件のsetupに`confirm` |
| `examples/reference-host/test/shadow.test.mjs`、`gateway-write.test.mjs`、`write.test.mjs` | 試験4件（§4） |
| `packages/plan-kysely/test/toctou.pg.mjs` | 試験1件（§4） |
| `scripts/faults/RV-01.mjs`（新規）、`scripts/faults/G1-03d.mjs`、`scripts/faults/I3-03a.mjs`、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（§5）。G1-03dの2件とI3-03aの1件は、置換の元の文を新しいコードに合わせた（同じ欠陥） |
| `docs/adr/ADR-060-composed-routes-and-upstream.md`、`docs/adr/README.md` | 「RV-01で改めたこと」、060の行の証跡 |

契約（contracts/11）、statusの集合、公開の型は変えていない。`WriteSetup.confirm`は今までどおり省略できる（DOC-17 §4.2のR-12の2: release noteに書く）。省略すれば、validateの拒否・`version_conflict`・`invalid`はいつも404になる。

## 3. 実装

### 3.1 facadeの`writeRoute`

答えの表のうち、資源があることを告げる答えは、どれもホストの`confirm`（「書込みの決定は、ホストの認可を含めて今も立つか」）がちょうど`true`のときだけにした。

| 結果 | 前 | 後 |
|---|---|---|
| validateの拒否 | 400 | 確かめられれば400、他は404 |
| 取引の`version_conflict` | 409 | 確かめられれば409。確かめられなければ決め直し、2回目も同じなら404 |
| 取引の`invalid`（ホストの規則） | 400 | 同上（400） |
| 入力のDLPの拒否・動かなかったDLP | 確かめられれば400・503、他は404 | 変えていない |
| `operation_conflict` | `visible()`なら409 | 変えていない（受領を見せてよいかの問い） |

- **`confirm`を使う理由:** `visible()`は「主体の受領を今見せてよいか」で、行への権限を問わない。`confirm`は決定の`policyRef`・`accessEpoch`・`resourceVersion`を受け、行を読み直してホストの認可まで確かめる（参照ホストの`disclosableNow`）。
- **決め直す理由:** 決定（`load`）と取引の間に行が変われば、`confirm`は決定のversionと今の行のversionの違いで`false`を返す。その場合に404を返すと、ふつうの同時更新の409が404になる。`denied`と同じく`prepare`から決め直せば、今の行で決め、そこでの衝突は確かめられて409になる（facadeの試験「the row changed between the decision and the transaction」）。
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
| facade「RV-01 (DOC-17 R-01): a validation refusal is 400 only when confirm…」 | validateの拒否は、`confirm`が`true`なら400、`false`・なし・`'true'`・例外なら404（例外の文は答えに出ない）。`confirm`は決定のversion・epoch・`policyRef`と要求のsignalで呼ばれる。404でも、同じ操作が先に確定していれば再生 |
| facade「RV-01 (DOC-17 R-02): version_conflict (409) and invalid (400) only when confirmed…」 | 確かめられない`version_conflict`・`invalid`は、2回の実行（`attempt` 1・2）の後に404。決定の後に行が変わったとき（1回目はversion 7、2回目は9）は、2回目に確かめられて409・400 |
| 参照ホスト（旧入口、Project）「RV-01 … as on no row」 | AccessKitは許しホストは拒む`p-04`で、外れた項目・許されない項目は404（ない行と同じ）。`expectedVersion`が0・1・2・99のどれでも404（正しい1も）。両方が許す`p-01`では400と409のまま。行と監査のイベントは変わらない |
| 参照ホスト（旧入口、Project）「RV-01: a transaction that compares versions before the permission still tells nothing…」 | 権限より先に`conflict`・`invalid`を返す取引（他のホストの取引の形）でも、`p-04`は2回の実行の後に404、`p-01`は409・400。旧入口の`disclosableNow`の確認を試す（参照ホストの取引の順を直したので、その取引ではこの確認に届かない） |
| 参照ホスト（Gatewayと旧入口、チケット）「RV-01 … on both entries」 | チケットにホストの認可を付け（`u-agent`の`t-2`を拒む）、Gatewayの`writeRoute`と旧入口の両方で、上と同じ答え |
| 参照ホスト（SQLiteの取引）「RV-01 (DOC-17 R-02): the transaction checks the epoch…」 | 権限が拒めば、`expectedVersion`の違い・行の変化・規則違反があっても`denied`。行がなければ`denied`。epochが古ければ`stale`。許されれば`conflict`、その後に`invalid` |
| PostgreSQL（`toctou.pg.mjs`）「RV-01 (DOC-17 R-02): the epoch, the row and the permission…」 | PostgreSQLの参照の取引で同じ |

`pnpm test`は741件（G1-03eの735件に、facade 2件・参照ホスト4件を足した）。`pnpm run test:postgres`は91件（90件に`toctou.pg.mjs`の1件）。

## 5. 欠陥注入

`node scripts/fault-injection.mjs <ID> --allow-dirty --json <file>`。各一覧のbaselineはpassした。

| 一覧 | 結果 |
|---|---|
| RV-01（新規、15件。段: build・facade.test・host.test・toctou.pg） | 15/15を検出 |
| G1-03d（置換の元の文を2件改めた） | 同値でない34件すべてを検出、同値3件（G1-03eの再実行と同じ） |
| I3-03a（置換の元の文を1件改めた） | 同値でない12件すべてを検出、同値1件（同上） |

RV-01の各欠陥と、検出した段。

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | validateの拒否でconfirmを聞かずに400にする | 検出（facade.test） |
| 2 | version_conflictとinvalidでconfirmを聞かない | 検出（facade.test） |
| 3 | 確かめられない衝突を決め直さずに404にする | 検出（facade.test） |
| 4 | 2回目も確かめられない衝突を409にする | 検出（facade.test） |
| 5 | 旧入口のvalidateの拒否をdisclosableNowなしで400にする | 検出（host.test） |
| 6 | 旧入口のconflictとinvalidをdisclosableNowなしで答える | 検出（host.test） |
| 7 | SQLite: expectedVersionを権限より先に比べる | 検出（host.test） |
| 8 | SQLite: 行のversionを権限より先に比べる | 検出（host.test） |
| 9 | SQLite: 行がなければconflictにする | 検出（host.test） |
| 10 | SQLite: 規則を権限より先に確かめる | 検出（host.test） |
| 11 | SQLite: expectedVersionを比べない | 検出（host.test） |
| 12 | PostgreSQL: expectedVersionを権限より先に比べる | 検出（toctou.pg） |
| 13 | PostgreSQL: 行のversionを権限より先に比べる | 検出（toctou.pg） |
| 14 | PostgreSQL: 行がなければconflictにする | 検出（toctou.pg） |
| 15 | PostgreSQL: 規則を権限より先に確かめる | 検出（toctou.pg） |

- 最初の実行では6を見逃した（14/15）。参照ホストの取引の順を直したので、旧入口が`conflict`を受けるのは、ホストが許す行だけになっていた。権限より先に`conflict`・`invalid`を返す取引で旧入口を試す試験（§4）を足し、再実行で15/15になった。

## 6. 確かめたこと

| コマンド | 結果 |
|---|---|
| `pnpm test` | 741/741 pass |
| `pnpm run test:postgres` | 91/91 pass |
| 欠陥注入 RV-01・G1-03d・I3-03a | §5 |
| `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256` | 29件OK |
| `git diff --check` | 問題なし |

- DOC-17のR-01・R-02の再現（scratchpadのscript）と同じ要求を、参照ホストの試験（§4）にした。直す前のコードでは、そこでの答えは400・409だった（DOC-17 §3.1）。

## 7. 安全上の残余リスク

- `confirm`はホストの関数である。ホストが`confirm`で自分の認可を確かめなければ（いつも`true`を返すなど）、400・409は今までどおり存在を告げる。`writeRoute`の文書と、release noteの「誤りやすい使い方」に書く（DOC-17 §4.2のR-12の2）。
- 取引の順は、参照ホストの取引（SQLite・PostgreSQLの参照）で直した。他のホストの取引が権限より先にversionを比べても、facadeの`confirm`が404にする。`confirm`もなければ、400・409は答えない（404）。
- 決め直しは、`version_conflict`・`invalid`の確かめられない場合にも起きる。取引は2回呼ばれ得る（受領と行のロックで、確定は多くて1回）。

## 8. 次

- 独立レビューのレビュアーに、このdeltaの差分を見てもらう（DOC-16 §4.1の4）。POが解消を確かめる。
- RV-02（R-05: `upstreamLoad`が`STALE_CONTEXT`のまま呼ぶ）。
