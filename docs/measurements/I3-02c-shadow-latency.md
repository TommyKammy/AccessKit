# I3-02c | shadowの遅延の計測（PostgreSQL）

- 実施日: 2026-12-15 JST
- ブランチ: `i3/02c-shadow-latency`（main `b87b2ef`の上）
- 位置付け: I3-02の3つ目のdelta。ADR-054の残余リスク「shadowは要求の経路を遅くする」（I3-02a §7）を、参照実装で計測する。評価の時間の上限は、I3-02aで「既存業務ホストで計測して決める」とした。その判断の材料として、参照実装での遅れの大きさと内訳を示す
- 受入: 読取り・一覧・更新の各経路で、既存ホストだけ（`off`）、shadow、dualを、同じ接続・同じ行・同じ順序の偏りなしで計測すること。shadow − offを経路と主体ごとに示すこと。計測の各回の応答が正しいこと（offとshadowが同じ応答、全件commit）
- 置き場所: 製品APIは増やさない。試験側の参照実装（`pg-shadow.mjs`）に`off`を足し、計測は`bench/shadow.mjs`（`pnpm run bench:shadow`）
- 関係: ADR-054（§1、Verification evidence）、ADR-045、DOC-01 D17
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Kysely 0.29.9、pg 8.23.1（試験だけ）、PostgreSQL 17.12（公式イメージ、I3-01aと同じdigest、使い捨てのコンテナ）

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/plan-kysely/test/pg-shadow.mjs` | `off`（§2）。既存ホストの一覧の文のtenantを`COLLATE "C"`にした（§3） |
| `packages/plan-kysely/test/shadow.pg.mjs`（1件追加、計15件） | `off`の試験（§5） |
| `packages/plan-kysely/bench/shadow.mjs`（新規）、`pnpm run bench:shadow` | 計測（§3） |
| `docs/measurements/I3-02c-shadow-bench-raw.json`（新規） | 計測のraw samples |
| ADR | ADR-054（§1、Verification evidence）、README |

製品パッケージ（`src/`）、契約、fixtureは変えていない。依存も増やしていない（lockfileの変更なし）。

## 2. `off`（基準）

shadowの遅れを測るには、AccessKitを評価しない同じ経路が要る。`pg-shadow.mjs`の`readTicket`・`listTickets`・`shadowUpdate`に`mode: 'off'`を足した。

- 既存ホストだけの経路。AccessKitを評価せず、savepointも置かず、差異を記録も数えもしない。応答と書込みはshadowと同じ。
- 段階（ADR-054 §1）ではない。AccessKitを適用する前の状態で、計測の基準である。`admits('off')`はshadowと同じく既存ホストの結果である。
- 試験（§5）で、offがshadowと同じ応答・書込みをし、AccessKitを呼ばず、何も記録・計数しないことを確かめた。

## 3. 計測の方法（`bench/shadow.mjs`）

- **データ:** `bench/list.mjs`（I3-01d）と同じ固定seedで、org-aに10万行、org-bに1万行。所有者は100人の従業員、restricted 5%、status open・resolved・closed、priority 1〜4。既存ホスト自身のデータとして、org-aの1%（974件）を、所有者でない従業員に割り当てる。一覧のindexと統計（`pg-list.mjs`の`LIST_SCHEMA`）を置く。
- **接続:** アプリのrole（RLSあり）の1接続。独立の子process 3回（`--runs`）を順に走らせる。
- **経路と主体:**
  - 読取り: agent、従業員（`u-emp-007`）、auditor、L1。固定seedで選んだ10万行のIDを、3つの段階でそれぞれ読む。warmup 50、計測 500。
  - 一覧: agent、従業員、L1（auditorは既存ホストが何も出さないので除く）。100件のページ。段階ごとに自分の位置で進め（off・shadowは既存ホストのキーセット、dualはcursor）、終わりで最初に戻る。warmup 30、計測 300。
  - 更新: agent。両側が更新を許すticket（restrictedでなく、closedでない）から選び、statusをopenかresolvedにする。warmup 20、計測 200。dualのversionとepochは呼出しの前に読み、時間に含めない（クライアントは読取りで持っている）。
  - 評価（DBなし）: 一覧の主体ごとに、既存ホストの最初のページの100行に対して、process内のAccessKitの仕事（`planAccess`、`whereOf`、各行の`authorize`）だけを計る。warmup 30、計測 300。
- **偏りの除去:** 各sampleで、3つの段階を回転する順で走らせる。機械の揺れが3つに等しくかかる。
- **数えるもの:** 呼出しから結果までの時間と、送った文の数（BEGIN・COMMITを含む往復）。shadowの差異は、commitの後に数えるだけのsinkへ送る（1回あたり約69,200件）。
- **応答の確認:** offとshadowの応答（読取り、ページ）が同じ、offとshadowの更新がcommit、dualが`ok`・`not_found`・`committed`のどれか。違えば失敗にする。3回とも失敗は0件だった。
- **既存ホストの一覧の文（変更）:** 代役の既存ホストの一覧の文は、tenantをデータベースの照合順序で比べていた。一覧のindexは`tenant_id collate "C"`なので、indexが効かず、毎ページでtenantの全行を読んで並べていた（10万行のEXPLAIN ANALYZEで、agentのページの実行が約6.5 ms、並列のseq scanとsort）。実際の既存ホストには自分の一覧のindexがあるはずなので、tenantを`COLLATE "C"`で比べる形に直した。応答は変わらない（IDはASCII）。直す前の計測では、一覧のoffのp50は約10〜18 ms、shadow − offのp50は約4.6〜6.1 msだった（§4とraw samplesは、直した後の、commitしたコードでの計測である）。

## 4. 結果（`pnpm run bench:shadow`、3回）

時間はms。範囲は3回の各回の値の最小〜最大。

| 経路 | 主体 | 文の数 off / shadow / dual | off p50 | shadow p50 | dual p50 | shadow − off p50 | shadow − off p95 |
|---|---|---|---|---|---|---|---|
| 読取り | agent | 5 / 7 / 7–9 | 1.75–1.76 | 2.40–2.41 | 3.18–3.20 | 0.65–0.65 | 0.77–0.79 |
| 読取り | 従業員 | 5–6 / 7–8 / 8–9 | 1.97–2.04 | 2.58–2.70 | 2.59–2.67 | 0.61–0.66 | 0.67–0.74 |
| 読取り | auditor | 5 / 7 / 7 | 1.61–1.66 | 2.20–2.25 | 2.19–2.25 | 0.59–0.60 | 0.66–0.69 |
| 読取り | L1 | 5 / 7 / 7–9 | 1.61–1.73 | 2.21–2.38 | 2.33–2.45 | 0.60–0.65 | 0.66–0.68 |
| 一覧 | agent | 5 / 8 / 11 | 2.27–2.39 | 5.63–5.83 | 7.64–8.59 | 3.36–3.45 | 3.96–4.28 |
| 一覧 | 従業員 | 5 / 8 / 8–11 | 4.41–4.44 | 8.35–8.58 | 8.15–15.30 | 3.93–4.14 | 4.67–5.10 |
| 一覧 | L1 | 5 / 8 / 8–11 | 2.44–2.56 | 6.27–6.48 | 8.52–9.23 | 3.83–3.92 | 4.49–5.42 |
| 更新 | agent | 6 / 8 / 11 | 2.24–2.25 | 2.91–2.95 | 4.23–4.25 | 0.67–0.70 | 0.64–0.85 |

process内のAccessKitの評価（DBなし、一覧の1ページ100行）:

| 主体 | allow | p50 | p95 |
|---|---|---|---|
| agent | 98 | 0.59–0.60 | 0.72–0.78 |
| 従業員 | 96 | 0.65–0.67 | 0.74–0.78 |
| L1 | 98 | 0.57–0.58 | 0.67–0.69 |

（従業員の評価の100行は、既存ホストの最初のページで、所有と割当ての行である。）

### 読み方

- **読取り・更新（1行）:** shadowは、p50で約0.6〜0.7 ms遅い。文が2つ増える（`savepoint`と`release`）。offの1文あたりは約0.35 msなので、増えた分は、ほぼこの2往復である。1行の`authorize`のprocess内の時間は、一覧の100行で0.6 ms前後なので、1行では小さい。
- **一覧（100行）:** shadowは、p50で約3.4〜4.1 ms遅い。offの約1.9〜2.6倍である。文が3つ増える（`savepoint`、planの句をページのIDに当てる1文、`release`）。内訳は、3往復（約1 ms）、process内の評価（約0.6 ms）、残り（約1.8〜2.5 ms）はplanの句の文の実行と、差異の記録の作成である。残りの2つは分けて測っていない。
- **dual:** 読取りは、確認の文（version、snapshot）が加わり、shadowと同じかやや遅い。一覧は、cursorの確認と発行（共有store）とページの確認を含むので、shadowより遅い（agent、L1）。更新は、AccessKitのreceiptとeventを書くので、off・shadowと同じ仕事ではない。
- **揺れ:** 一覧の従業員のdualは、1回目のp50が15.30 msで、2・3回目（8.15〜8.40 ms）と違う。この前の3度の計測（§3の文を直す前の1度を含む）でも、1回目だけが同じように遅かった（15〜17 ms）。原因は分けていない（1回目の子processだけに起きる、cursorの表かplanの準備の何か、と推測するが確かめていない）。他の行では、3回の差は小さい。
- **この数字の範囲:** 機械とコンテナに依存する。既存業務ホストの規則（表、外部サービス）、接続の往復の時間、行の大きさでは違う。上限ではない。

## 5. 試験と欠陥注入

### 試験（`pnpm run test:postgres`、71件中71件pass。うちI3-02cの追加1件）

| 試験 | 確かめること |
|---|---|
| off（`shadow.pg.mjs`） | 4人の主体の読取り（15行）と一覧（4ページ）で、offの応答がshadowと同じ。更新は既存ホストの判定どおりcommit・deny。AccessKitの評価（呼ぶと例外になる代わり）が一度も呼ばれない。差異の記録が0件で、評価の計数（`evaluated`・`evaluationErrors`）が増えない。`shadowUpdate`は`off`と`shadow`以外を拒否する |
| 合成（既存の試験に追加） | `admits('off')`は既存ホストの結果 |

### 欠陥注入

`pg-shadow.mjs`のoffに欠陥を1つずつ注入し、`shadow.pg.mjs`を走らせた（`node packages/plan-kysely/test/run-postgres.mjs --run packages/plan-kysely/test/shadow.pg.mjs`）。5件すべてを検出した。

| 欠陥 | 失敗した試験の数 |
|---|---|
| offの読取りでAccessKitを評価する | 1 |
| offの一覧でAccessKitを評価する | 1 |
| offの更新でAccessKitを評価する | 1 |
| `admits('off')`をdualと同じ（AND）にする | 1 |
| offの読取りで既存ホストのfieldを使わない | 1 |

最初は6件目として「offの観察（計数と記録）をshadowと同じにする」も注入したが、検出されなかった。offの経路は評価の前に返るので、観察に触れない。この分岐は振る舞いに効かないので、コードから消した。

注入はscratchpadのscriptで行い、各回の後に元のファイルに戻した。最後の`git status`で、注入の残りがないことを確かめた。

**再現（I3-03b）:** `pnpm run faults -- I3-02c`（`scripts/faults/I3-02c.mjs`）。消した死んだコードへの6件目を除く5件。I3-03bの時点で、5件すべてを検出した。

一覧の文のtenantの`COLLATE "C"`は、応答を変えないので試験では検出できない。計測（§3）とEXPLAINで確かめた。

### 検証

| コマンド | 結果 |
|---|---|
| `pnpm run test:postgres` | 71件中71件pass。コンテナは残っていない |
| `pnpm run bench:shadow -- --json <file> --raw docs/measurements/I3-02c-shadow-bench-raw.json` | 3回とも失敗0件（§4） |
| `pnpm test` | 500件中500件pass、boundaries ok |
| `pnpm run package:check` | exit 0 |
| `pnpm audit` | 既知の脆弱性なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1/`） | 29件中29件OK |

## 6. 引継ぎ

- **評価の時間の上限（ADR-054の残余リスク）:** 参照実装では、1行の経路の遅れは文2つの往復、一覧のページの遅れは文3つとページの評価である。上限は、既存業務ホストで同じ計測（off・shadowの差）をして決める。`bench/shadow.mjs`の形（段階の回転、応答の確認、文の数）をそのまま使える。
- **改善の候補（別のdelta）:**
  - 1行の経路のsavepoint: 既定の評価（`authorize`）は文を出さない。文を出さない評価には、savepointは要らない（ADR-054 §2が守るのは、失敗した文がホストのtransactionを中断させないことである）。文を出す評価のときだけsavepointを置けば、1行の遅れはほぼなくなる見込みである。測っていない。
  - 一覧のplanの句の文: ページのIDに当てる1文は、`plan_mismatch`を見つけるための文である。標本化（ページの一部だけ）にすれば減る。見逃しが増えるので、POの判断が要る。
- 改善計画の次の項目: 観測の集計の形（段階1の3）。

## 7. 安全上の残余リスク

- **代役の既存ホスト:** 既存ホストの規則と一覧の文は、試験のための代役である。実際の既存業務ホストのoffの時間は、ここと違う。shadow − offの大きさも、往復の時間とページの行数で変わる。
- **差異の記録のsink:** 計測のsinkは数えるだけである。実際のsink（ログ、キュー）は、commitの後に非同期で動くが、同じprocessの資源を使う。その負荷は測っていない。
- **1接続・直列:** 同時の要求の下での遅れ（ロック、接続のpool）は測っていない。
- **ADR-054はproposed:** 採否はPOが決める。
