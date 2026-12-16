# ADR-047 | I1のGateの確かめ方（10万行の一覧、epoch粒度の率、比較の報告、所有の属性のindex）

- Status: accepted（DOC-02、2026-12-16 PO決定。同時に、I1のGateをGoと確定した）。起案: I1-08e、2026-12-06
- Date: 2026-12-06
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 08 §2（DB一覧、epoch粒度）、08 §4 I1、09_Workplan I1、ADR-016（epoch）、ADR-031（D1/E1 Gate）、ADR-038・ADR-039（一覧planとcursor）、ADR-045（AND合成と比較の報告）

## Context

08 §4は、I1のGateを「I01〜I08・I10、実DBで更新/失効/paging/outbox。I09（I1-09）が未実施ならmockと区別してConditional Go。既存業務ホストの認可を置き換える許可ではない」とする。08 §2は、次の2つを測るとする。

- **DB一覧:** 10万の合成行、100件のpage、同一tenantのfilter、適切なindex、単体一致確認込みでp95 100 ms以下（初期目標）。
- **epoch粒度:** 同一tenantで主体のrole変更を一定頻度で起こし、無関係な主体の読取・cursorの`STALE_CONTEXT`率が0。

I1-01〜I1-08dの受入試験は、各受入を個別に確かめた。I10は、20回の変更での確認（I1-04）と、cursorの1件の確認（I1-03）だった。

## Decision（提案）

### 1. 一覧の計測（`pnpm run bench:list`）

- 参照ホストを実loopback HTTPで動かし、cursorでページを順にたどる（最後まで行けば最初から）。
  - 応答の本文の終わりまでを1件の時間とする。
  - 各行は単体の読取りの経路（loadと最終確認）を通り、ページの確認も含む（「単体一致確認込み」）。
- **データ:** 固定のseedの合成行。計測するtenantに100,000行、別tenantに10,000行（tenantのfilterを効かせる）。
- **scenario:** 密な一覧（agent、maintainer）、filter付き、疎な一覧（自分の行だけのemployee）、条件付きの一覧（auditor、L1 service）。既存ホストの認可をAND合成したProject（member、該当なしのguest）も含める。
- **回数:** 独立した3 run（別process）。各scenarioでwarm-up 100回の後に1000回を測る。各runのp95を100 msと比べる。
- **記録:** raw samples、1ページのlookupの数（I1-02 #4のN+1）、最初のページのquery plan。
- CIには入れない（1 runに数分かかる）。Gateと、一覧の経路を変えたときに実行する。

### 2. 所有の属性のindex

規則が主体と比べる属性（`eqPrincipalId`: Ticketの`ownerId`、Projectの`leadId`）に、`(tenant_id, <列>, id)`のindexを置く。

- **理由:** indexがないと、1人の疎な一覧や空の一覧は、ページごとにtenantの行をIDの順に走査する。
- 他の属性（status・visibility等）の条件は、密な一覧になるので主キーの順で足りる。疎な条件の一覧が要る型は、その型のホストがindexを加える（08 §2「適切なindex」）。
- **PostgreSQL（I3-01d、ADR-037）:** 句は文字列を`COLLATE "C"`で比べ、並べるので、indexも`COLLATE "C"`で宣言する（`(tenant_id collate "C", id collate "C")`と`(tenant_id collate "C", <列> collate "C", id collate "C")`）。データベースのcollationの主キーは、その順に使われない。さらに、句の長さの確認（`octet_length`）に式の統計を置く。統計がないとplannerは密な一覧を小さく見積もり、tenantの全行を読んで並べる。10万行の計測は`pnpm run bench:postgres`（同じ分布のticketsの5 scenario、独立3 run、1ページの文の数と、スキーマの3つの状態の最初のページの計画を記録）。PostgreSQLの1ページは、行をまとめて読み、その読取りから各行を判定する（I1-02 #4のN+1を、行ごとに読む形で測るとp95が予算を超えた）。

### 3. epoch粒度の率（`test/i1-gate.test.mjs`）

- 同一tenantで、1人の主体の権限を3操作に1回変える。他の主体は、単体の読取りと一覧のページ（cursorを持ち続ける）を行う。600操作で、変更200回。
- 2つのfixtureで行う。
  - Ticket: roleの変更（directory）。
  - Project: 既存ホストのprojectごとのmember（追加・削除、ADR-045）。
- **判定:**
  - 無関係な主体: stale retry 0、cursorの拒否0、配送されない応答0（率0）。
  - 変更された主体: 毎回、次の読取りが新しいsnapshotで決め直され、古いcursorは拒否される（率1）。
- CIで毎回実行する（数秒）。

### 4. 比較の報告（`examples/reference-host/bench/compare.mjs`）

- 合成のProject 100,000行で、主体の種類ごとに`compareAccess`（ADR-045 §4）を読取りと更新で実行する。
- 両方が許す・片方だけが許す行の件数と、読取りの一覧の形と行の判定の一致を記録する。一致しなければ失敗とする。

### 5. 判定

- 受入ごとに、満たす・満たさない・未実施を、試験と記録で示す。
- I09（I1-09）が未実施なら、I1は**Conditional Go**とし、mockの契約とは区別する。
- Goは、参照ホストでAccessKitを使える判断であり、既存業務ホストの認可を置き換える許可ではない（08 §4）。

## Alternatives

- **一覧の計測を`pnpm run bench`に入れる:** E1-04の`bench`はPRごとにCIで実行する。10万行の作成と1000ページ×scenarioは、PRのCIには長い。
- **全属性にindexを置く:** 書込みとDBの大きさが増える。規則が主体と比べる属性は、1人の一覧の形を決めるので必須とし、他は型ごとにする。
- **epoch粒度をbenchで測る:** 率の判定は時間に依存しない。試験にすれば、CIで退行を見つけられる。

## Security invariants

- INV-11: epochの変更は、その主体の古い判定・cursorだけを無効にする（I10）。
- INV-12: 計測の一覧も、認可をLIMITの前に置く同じ経路である（計測のために省かない。08 §2「セキュリティ検査を省略して達成してはならない」）。

## Compatibility

- 表にindex`tickets_owner`・`projects_lead`を加える（新しいDBで作る）。振る舞いは変わらない。
- ルートの`package.json`に`bench:list`を加える。CIは変えない。

## Verification evidence

I1-08e（[Gateの報告](../measurements/I1-08e-i1-gate-report.md)）。PostgreSQLの一覧はI3-01d（[記録](../measurements/I3-01d-list-cursor-index.md)）。

## Rollback

indexを除いても、結果は同じで、疎な一覧が遅くなるだけ。
