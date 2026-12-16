# ADR-054 | 既存業務ホストへの適用の2段階（Shadow Evaluation → Dual Enforcement）

- Status: accepted（DOC-02、2026-12-16 PO決定。ホストごとに段階（shadow → dual → 移行）を進める判断は、これとは別にPOが行う）。起案: I3-02a、2026-12-08。置き場所（Contextの「製品APIは増やさない」）は、一覧の1ページ（`host`・`hostReadFields`を含む）についてだけ、ADR-055（accepted、2026-12-16）で改めた。`pg-shadow.mjs`・`pg-compare.mjs`・`observation.mjs`は試験側のまま
- Date: 2026-12-08
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: DOC-01 §5（D17、I3-02）、05 §2（AND合成、ORしない、差異はレビュー）、ADR-045（AND合成、差異の記録、比較の報告）、ADR-037（PostgreSQL・Kysely adapter）、ADR-039（cursor）、ADR-016（epoch）、12 INV-01・INV-11・INV-12・INV-14

## Context

DOC-01 §5（D17）は、既存業務ホストへの適用（I3-02）を次の段階に分ける。05 §2の「shadow比較ではAND合成」を、この順に読み替える。

1. **Shadow Evaluation:** 既存業務ホストの認可結果を変えない。AccessKitを並行して評価し、判定の差異（allow/deny/error、field集合）を記録するだけにする。記録には原文・属性値を含めない。
2. **Dual Enforcement:** 差異を分析して、解消または説明した後に進む。両者がallowのときだけallowにする（AND合成）。どちらかがdeny・errorなら拒否し、ORしない。
3. 正式な移行（既存の認可を外す）の可否は、Dual Enforcementの結果を見てPOが判断する。

ADR-045（I1-08c）は、2段目のAND合成と差異の記録を、参照ホスト（SQLite）で決めた。そこでは「既存ホストだけを強制し、AccessKitは記録だけ（観察）」を代替案として退けている。D17は、既存業務ホストへの適用の最初の段階として、これを採る。

- ADR-045の題の「shadow比較」は、AND合成のことである。以後は、D17の語（Shadow Evaluation、Dual Enforcement）を使う。

既存業務ホストは、このpublicリポジトリの外にある。I3-02aでは、2段階の形をPostgreSQLの試験側の参照実装として決める（PO決定、2026-12-08）。既存業務ホストへの適用は、その形に従う。

- 参照実装は`packages/plan-kysely/test/pg-shadow.mjs`。製品APIは増やさない（I3-01c・I3-01dと同じ置き場所）。

## Decision（提案）

### 1. 段階はホストの設定（型 × action）

- 段階（`shadow`か`dual`）は、ホストが型とactionごとに設定する。要求の値（header、query、本文）からは決めない。要求の側が段階を選べると、`shadow`を選んでAccessKitの拒否を外せるからである。
- 既存の認可（`hostAuthorization`、ADR-045 §1）のない型は、今までどおりAccessKitだけで決める。
- 段階を進める順は、shadow → dual → 移行（POの判断）。戻すときは逆の順。dualからshadowへ戻すと、AccessKitの拒否が効かなくなるので、戻した記録を残す（§5）。
- 参照実装の`off`は、AccessKitを適用する前の既存ホストだけの経路である（I3-02c）。段階ではなく、shadowの遅れを測る基準にする。AccessKitを評価せず、何も記録しない。

### 2. Shadow Evaluation

既存ホストの判定・応答・書込みを、そのまま使う。AccessKitの評価は、その横で同じ状態に対して行い、差異を記録するだけである。

| 経路 | 既存ホスト（結果を決める） | AccessKit（記録だけ） |
|---|---|---|
| 単体の読取り | 自分の規則で判定し、自分のfieldで応答する | 同じtransactionの同じsnapshotと行で`authorize` |
| 一覧 | 自分の条件で自分のページを作る（キーセット） | ページの各行を`authorize`で判定する。planの句をページのIDに当てる1文で、planと`authorize`の一致も確かめる |
| 更新 | 自分のロック、判定、書込み | ホストのロックの後に、同じtransactionで`authorize`。receiptもeventも書かない |

- **AccessKitは結果を変えない:**
  - AccessKitの例外、形の違う結果、失敗したSQLは、どれも`error`として記録する。応答と書込みは、既存ホストだけの場合と同じである。
  - 既存ホストのtransactionの中のAccessKitの文は、savepointの下で行う。失敗した文はsavepointまで戻し、ホストのtransactionを続ける。PostgreSQLでは、失敗した文がtransactionを中断させるからである。
- **AccessKitは何も書かない:** receipt、outbox、cursorは、既存ホストの書込みではない。一覧の続きは、既存ホスト自身の位置（キーセット）で行う。
- **同じ状態で比べる:** AccessKitの評価は、応答の後ではなく、要求の経路で、同じsnapshotと行に対して行う。後で別に評価すると、その間の変更が差異に見える。
- **一覧で見えない差異:** 既存ホストが出さず、AccessKitだけが許す行は、ページに現れない。それは比較の報告（ADR-045 §4、`compareAccess`）で見る。
- **一覧のplanの比較は同じ行の状態で:** planの句は、ページのIDの今の行に、versionと一緒に当てる。既存ホストがページを読んだ後に変わった行（versionが違う行）は、planと`authorize`の比較から外す。READ COMMITTEDでは、句が新しい行を、`authorize`が読んだ行を見るので、違いが`plan_mismatch`に見えるからである（PR #43のレビュー）。

### 3. Dual Enforcement

ADR-045 §2のAND合成である。I3-02aでは、PostgreSQLでの形を次のように決める。

- **単体の読取り:** 既存ホストとAccessKitの両方がallowのときだけ応答する。返却するfieldは、その主体・行に対して既存ホストとAccessKitが開示できるfieldの積集合とする（PO採用）。
  - 判定の後に確認をする（03 §4）。行のversionとsnapshotを読み直し、どちらかが違えば1回だけ判定し直す。2回目も違えば拒否する。
  - ticketの変更（例: 閉じる）は、versionを進めるが、どのepochも進めない。そのため、epochだけでなくversionも確かめる（PR #43のレビュー）。
- **一覧:** 既存ホストの読取りの規則を、SQLの条件（`listClause`）として、planの句とANDで結ぶ。filter・ORDER BY・LIMITの前に置く（`pageOf`の`host`）。
  - 各行の返却fieldにも単体読取りと同じ積集合を適用する。既存ホストの項目規則はホスト側の設定で渡す。
  - ページの形は、I3-01dのbatched（行の後のページの確認、epochの確認、cursorの共有store）のままである。
  - cursorは、既存ホストの条件つきの一覧に束縛する。条件のない一覧のcursorとは取り替えられない。
- **更新:** AccessKitの更新transaction（I3-01b・I3-01cの`updateTicket`: ロック、receipt、event）の再確認で、両方の判定を同じsnapshotと行に対して行う。evidenceはAccessKitのもの。
  - AccessKitのallowは、変更するfieldがすべてその判定のfieldに含まれるときだけ、変更を覆う（参照ホストと同じ）。1つでも外れれば、変更の全体を拒否する。`updateTicket`が見るのは表の書込み可能な列だけで、policyのfieldは見ないからである（PR #43のレビュー）。
  - shadowの更新でも、同じ規則でAccessKitの結果を決め、差異として記録する。

### 4. 差異の記録

両段階で同じ形である。値は含めない（INV-14）。

- **項目:**
  - 経路（`read`・`list`・`update`）、段階、resource typeとID、主体のID、action。
  - AccessKitの結果: `allow`、理由コード、`error`のどれか。
  - 既存ホストの結果: `allow`、`deny`、`error`のどれか。
  - 両方がallowのとき、片方だけが出すfieldの名前（`fields.accesskitOnly`、`fields.hostOnly`）。ADR-045の記録に加えた項目である。D17が「field集合」の差異を挙げているため。
- **記録しない:** 結果が一致し、fieldの名前も一致するとき。両方が拒否するとき（理由が違っても）。
- **一覧（shadow）:** ページの各行の差異に加えて、planの句と`authorize`が違う行を`plan_mismatch`として記録する。dualでは行をSQLで合成するので、行ごとの差異は出ない（ADR-045 §3と同じ）。
- 記録の送り先（ログ、指標）は、既存ホストが決める。件数は、差異の種類ごとの指標にする（ADR-046の`hostMetrics`の形）。

shadowでは読取・一覧・更新の差異を業務transaction確定後に配送する。同期例外と非同期の配送失敗を計数し、業務の応答と更新は維持する。参照実装の `shadowCounts()` はプロセス単位の累積値で、一覧は評価した行単位で数える。実ホストでは全インスタンスの観察区間・再起動・収集欠損を追跡する。その形は§7。

### 5. shadowからdualへ進む条件

POが判断する。判断の材料として、少なくとも次を揃える。

1. 記録した差異を種類ごと（既存ホストだけがallow、AccessKitだけがallow、fieldの違い、`error`）に分け、どれも解消したか、説明できる。説明は、policyの意図した違いか、既存ホストの規則の不具合か、のどちらかである。
2. POが定めた観察期間について、対象経路別に評価件数と評価エラー数（既存ホストの拒否時も含む）を確認する。評価実績があり、エラーが0件で、差異記録の失敗・未完了・集計の欠損がないことを確かめる。

1と2の集計の形は§7。
3. 比較の報告で、全行について次を確かめた: `listConsistent`、既存ホストの`check`と`listClause`の一致、planの句と`authorize`の一致。報告の形は§6。
4. 一覧の最初のページの計画を、既存ホストのDBで確かめた（I3-01d: `COLLATE "C"`のindexと、長さの条件の統計）。

dualから移行（既存の認可を外す）へ進むかは、D17の3のとおりPOが判断する。この判断はこのADRの範囲外である。

### 6. 比較の報告（PostgreSQL、I3-02b）

ADR-045 §4の比較の報告を、PostgreSQLでは次の形にする（参照実装は`packages/plan-kysely/test/pg-compare.mjs`）。運用者の道具で、HTTPには出さない。

- **1つの状態で比べる:** 報告のすべての文（tenantの行、planの句、既存ホストの条件、既存ホストの`check`が読むデータ）を、1つのREPEATABLE READ・READ ONLYのtransactionで行う。
  - 報告の途中のcommitで、両側（または片側の2つの形）が違って見えることはない。
  - 報告は何も書かない。`check`が書こうとすれば失敗し、`error`として数える。
  - 既存ホストの`check`の文は、savepointの下で行う。失敗した文は`error`として数え、報告を続ける。
- **何に対する報告かを示す:** 主体のsnapshotは同じtransactionで読む。報告には、policyのref（ID・revision・digest）、tenantのpolicy epoch、主体のaccess epochを含める。
  - 渡したpolicyがその時点のtenantのpolicy epochのものでなければ、比べない（`policy_changed`）。
- **tenantの行だけ:** tenantの条件を報告の文自体に持つ。RLSを迂回する接続（運用者の接続）でも、他のtenantの行を比べない。
- **項目:**
  - 両方が許す行、AccessKitだけ、既存ホストだけの件数と、片側だけのID。
  - それぞれの結果ごとの件数（AccessKitは`allow`・理由コード・`error`、既存ホストは`allow`・`deny`・`error`）。
  - 両方が許す行のfield集合の差（D17）: 片側だけのfieldの名前の組ごとに、行の数とID。
  - 読取りでは、両側の一覧の形と行の形の一致（`listConsistent`）。
- **IDの上限:** 件数は常に全件。IDの一覧は、それぞれ最大`maxIds`件（既定1000）で、超えたら`truncated`。
- 値は含めない（INV-14）。IDは不透明IDである。

### 7. 観測の集計（I3-02d）

§5の1と2の材料を、全インスタンスの観察区間で集計する形にする（参照実装は`packages/plan-kysely/test/observation.mjs`）。

- **インスタンスの観察器:** 既存ホストのprocessごとに1つ持ち、差異の記録の送り先（§4）にする。
  - 記録を種類に分け、（段階、経路、種類、resource type、action）ごとの累積件数にする。種類は`host_only`（既存ホストだけがallow）、`accesskit_only`、`fields`、`error`、`plan_mismatch`、`invalid`（形の読めない記録）。
  - 種類ごとに、前回の出力からのresource IDの標本を上限つきで持つ。
  - 主体のID、行や要求の値は持たない。
  - 送り先として例外を出さない。読むと例外になる記録も、名前もIDもない`invalid`として数え、失わない。
- **出力（snapshot）:** インスタンスは定期的に、また正常な終了時に`final`として出力する。
  - 項目: インスタンスのID（起動ごとに新しい）、番号（0から連番。0は起動時のすべて0の出力）、インスタンスの時計、経路ごとの累積の評価件数・評価エラー数・配送の失敗数と未完了数、差異の累積件数と標本。
  - 累積にするのは、出力が1つ失われても件数を失わないためである。失われるのは、その間の標本だけで、番号の欠けで分かる。
- **集計（`summarize`）:** 観察区間を指定して、インスタンスごとに「区間の終わり以前の最後の出力」と「始まり以前の最後の出力」の差を足し合わせる。
  - 区間の端は、各インスタンスの出力の時点に丸める。
  - 再起動は、新しいインスタンスとして0から数える。
- **集計の欠損（どれかがあれば、区間は完全でない）:**
  - 形の違う出力
  - 同じ番号の違う出力
  - 時計の逆行
  - 区間の前の出力も起動時の出力もないインスタンス（始まりが不明。出力がすべて区間の後でも、起動時の出力がなければ同じ）
  - 区間の中の番号の欠け
  - 区間の後の出力も`final`もないインスタンス（停止か、まだ出力していない。最後の出力の後が不明）
  - 区間の前に`final`なしで出力が止まったインスタンス（区間の中で動いたかもしれない）
  - 累積の減少
  - 区間の終わりの配送の未完了
- **判断の材料（`gate`）:** 次の5つを示す。決めるのはPOである。
  - 対象経路のすべてに評価がある。
  - 評価エラーが0件である。
  - 配送の失敗・未完了が0件である。
  - 区間が完全である。
  - すべての差異が、§5の1の説明（`policy_intent`か`host_defect`）と（段階、経路、種類、型、action）で対応している。`error`・`plan_mismatch`・`invalid`は説明で済ませられない。

## Alternatives

- **最初からAND合成（ADR-045のまま）:** 既存業務ホストでは、説明されていない差異がそのまま利用者の拒否になる。D17は、差異を先に記録して分析することにした。
- **ORにする:** 05 §2とD17が禁じる。shadowでも、AccessKitのallowで既存ホストの拒否を覆さない。
- **応答の後に非同期でAccessKitを評価する:** 要求の経路の遅れは減る。ただし、評価の時点のsnapshotと行が応答のものと違い、その間の変更が差異に見える。同じtransactionで評価し、savepointで切り離す形にした。
- **要求ごとに段階を選ぶ:** §1のとおり、要求の側がAccessKitの拒否を外せる。
- **差異の記録に値を含める:** INV-14に反する。値は既存ホストのDBで、IDから確かめる。
- **shadowでもAccessKitのreceipt・eventを書く:** AccessKitが許していない書込みにも、AccessKitの判定の記録が付く。既存ホストの書込みの記録は、既存ホストが残す。

## Security invariants

- INV-01: dualでは、どちらかの`deny`・`error`・不明な値は拒否になる。shadowでも、AccessKitのallowは既存ホストの拒否を覆さない。AccessKitの形の違う結果は`error`で、allowにはならない。
- INV-11: 既存ホストの認可のデータの変更は、その主体のepochを同じ文で進める（ADR-045 §2）。dualの読取り・一覧・更新は、判定と同じepochの状態でだけ答える。
- INV-12: dualの一覧の行は、planと既存ホストの条件の両方を満たす。LIMITの前に絞る。
- INV-14: 差異の記録は、ID・結果・fieldの名前だけを含む。

## Compatibility

- 製品パッケージ（`src/`）、契約、fixtureは変えない。
- 試験側の参照実装の`pg-list.mjs`の`listPage`は、任意の`host`（主体から既存ホストの条件を作る関数）を受ける。渡さなければ、I3-01dと同じである。

## Verification evidence

I3-02a（[記録](../measurements/I3-02a-shadow-and-dual.md)）。実PostgreSQLでの2段階の試験と欠陥注入。

I3-02b（[記録](../measurements/I3-02b-compare-report.md)）。実PostgreSQLでの比較の報告の試験（独立の計算との一致、1つの状態、READ ONLY、上限）と欠陥注入。

I3-02c（[記録](../measurements/I3-02c-shadow-latency.md)）。実PostgreSQLでのshadowの遅れの計測（10万行、3回）。shadow − offのp50は、1行の読取り・更新で約0.6〜0.7 ms（`savepoint`と`release`の2往復）、一覧の100行のページで約3.4〜4.1 ms（3文とページの評価）。評価の時間の上限は、既存業務ホストで同じ計測をして決める。

I3-02d（[記録](../measurements/I3-02d-observation-summary.md)）。観測の集計の試験（インスタンス・再起動・出力の欠け・判断の材料）と、実PostgreSQLのshadowの経路での独立の計算との一致、欠陥注入16件。

I3-03a（[記録](../measurements/I3-03a-interleaving.md)）。文の区切りごとの割込み。dualの読取りと一覧は、変更されたデータを読んだ後に古い判定で答えない。shadowの一覧は、どの文の後に行が変わっても`plan_mismatch`を記録しない（versionの違う行を比べない欠陥を検出）。

## Rollback

段階の設定をshadowに戻す（§1）。既存ホストの認可だけで答える状態に戻る。
