# I1-08a | 参照ホストのresource型の記述（第二fixtureの準備、振る舞いは変えない）

- 実施日: 2026-12-05 JST
- ブランチ: `i1/08a-resource-types`（main `8cf0dd0`の上）
- 受入: なし（I1-08の準備のリファクタリング。既存の受入試験は、変更なしでpassすることを確かめた）
- 関係: I1-08（既存業務ホスト相当の第二fixtureとGate）、05 §2（Workspace/Projectは別fixture）
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite 3.54.1）、pnpm 12.23.0、TypeScript 6.0.3

## 1. I1-08の分割（PO決定、2026-12-05）

I1-08には、次がまとまっていた。

- 第二fixture（Workspace/Project）。
- shadow比較の計画（AND合成）。
- I1のGate（I01〜I08・I10の証跡、10万行の一覧の計測）。
- I1-01〜I1-07からの「I1-08（Gate）までに」の引継ぎ。

参照ホストはTicketに固定した作りだった（`host.mjs`は約1,000行）。パックの作業規則は「新機能と広範なリファクタリングを混在させない」とする。POは、次の順に1つずつPRにする分割を選んだ。

| delta | 内容 | 受入・引継ぎ |
|---|---|---|
| **I1-08a**（この記録） | 参照ホストのTicket固有の部分を、resource型の記述（descriptor）に移す。振る舞いは変えない | 既存の全試験が、変更なしでpassする |
| I1-08b | Workspace/Projectのfixture（catalog・policy・認可ケース）。Projectの単体GET・一覧・PATCH。membershipの剥奪（ホストの管理コマンド、epochの前進、監査、旧cursor・応答の無効化）。policyはPAPで公開・有効化する | Projectで、I01〜I08・I10。05 §2の表。I1-06の引継ぎ#3・#5、I1-03の引継ぎ#4、I1-04の引継ぎ#5 |
| I1-08c | shadow比較: 既存の認可の代役と、AccessKitの判定のAND合成（両方allowのときだけallow）。差異の記録 | 05 §2「両者の結果をORしない」 |
| I1-08d | 運用指標（ログだけの結果を指標にする）、outbox配送の間隔と停止、dead letterの扱い、deny・readの監査eventの要否 | I1-01 #4、I1-02 #5、I1-03 #5、I1-04 #3、I1-05 #2・#4、I1-06 #7、I1-07 #3・#4・#6 |
| I1-08e | I1のGateの報告: I01〜I08・I10の証跡、10万行の一覧のp95（08 §2）、一覧のN+1（I1-02 #4）、I09（I1-09）が未実施ならConditional Go | 08 §4のI1 |

backlog（`docs/plan/v0.1/planning/issue-backlog.csv`）は凍結しているので変えない。分割はこの記録で管理する。

## 2. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/src/resources.mjs`（新規） | resource型の記述の形と検査（`checkResource`）。Ticketの記述（`ticketResource({ store, writer, protections })`） |
| `examples/reference-host/src/host.mjs` | 型に固有の部分を、記述から取る。<br>・route `/v1/<path>/:id`・`/v1/<path>`。<br>・行の取得・一覧・行の対応付け（`resourceOf`・`valuesOf`）、一覧のfilter、読取りprofile、更新とその目的・action。<br>・関数名: `readTicket`→`readItem`、`listTickets`→`listItems`、`updateTicket`→`updateItem`。<br>・`createHost`は省略可能な`resources`を受ける。渡さなければ、今までの`store`・`writer`・`protections`からTicketの記述を作る |
| `examples/reference-host/test/resources.test.mjs`（新規、3件） | §3 |

他のファイル（db・write・snapshot・pap・audit・directory・試験）は変えていない。製品パッケージも変えていない。

**記述の項目:**

| 項目 | 内容 |
|---|---|
| `path` | routeの区切り（英小文字と`-`、32文字まで） |
| `type` | catalogのresource type |
| `protections` | tenant → 読取りprofile（`get`） |
| `listFilters` | 一覧のquery名 → `{ field, attribute }`（ADR-039） |
| `find(tenantId, id)` | tenantで絞った行 |
| `listIds(plan, page)` | planの行のIDの1ページ |
| `resourceOf(row)` / `valuesOf(row)` | ResourceSnapshot / 投影のfieldの値 |
| `update(args)`・`updatePurpose`・`writeAction` | 更新のtransaction、そのoperationの目的、catalogのaction。`update`がなければPATCHは405 |

- receipt（`store.findReceipt`）とPAPは、型に依存しないので変えていない。
- cursorは、もともとplanの`subjectType`に束縛している。別の型の一覧で使うと、`plan`の理由で拒否される。

## 3. 検証

| コマンド | 結果 |
|---|---|
| `node --test examples/reference-host/test/`（リファクタリングの後、試験は変えずに） | 115 tests / pass 115（I1-07の後と同じ件数） |
| `pnpm test`（typecheck、check:generated、check:boundariesを含む） | 377 tests / pass 377 / fail 0（I1-07の374件に、§3の3件を加えた） |
| `node --test examples/reference-host/test/`（新しい試験を含む） | 118 tests / pass 118 |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | ok |

`pnpm run package:check`と`pnpm run bench`は実行していない。製品パッケージは変えていないため。

| 試験（`test/resources.test.mjs`） | 内容 |
|---|---|
| 明示した記述は既定と同じ | Ticketの記述を`resources`で渡したホストと、渡さないホストで、同じ要求（単体GETの許可・別tenant・存在しないID、一覧のlimit・filter・不正なquery、余分なpath、writerなしのPATCH）の応答（状態・ETag・本文）が一致する。writerありの記述では、PATCHが確定する（receiptの目的と型、routeのログ） |
| 2つ目の記述 | 読取りprofileのない、更新のない記述（`archived-tickets`）を並べる。<br>・その単体GET・一覧は`no_policy`の404（routeのログはその型の物）。行は読まない。<br>・Ticketのfilterは使えない（400）。PATCHは405で、`allow: GET`。<br>・Ticketのrouteはそのまま動く。<br>・`/v1/ticketsx`・`/v1/archived`はrouteではない（404） |
| 作成時の拒否 | 形の違う記述（大文字・`/`・空のpath、`find`なし、`get`のない`protections`、`listFilters`がnull、`update`があって目的がない、null）、記述が0個、pathかtypeの重複は、ホストの作成時にTypeError |

## 4. 欠陥注入

`src/host.mjs`の1か所ずつを壊し、`test/resources.test.mjs`を実行した（実行後に元に戻した）。

| 壊した箇所 | 結果 |
|---|---|
| 単体GETで、記述の読取りprofileではなく既定の`protections`を使う | fail 1 |
| PATCHを、どれかの型が更新できれば全ての型で受ける | fail 1 |
| 一覧で、最初の記述のfilterを使う | fail 1 |
| 一覧のrouteの正規表現の末尾の`$`をなくす | fail 2 |

## 5. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | Projectの記述と、その行・更新のtransaction（`projects`の表、行の対応付け、書込み可能な列と業務規則） | I1-08b |
| 2 | PAPの読取りprofileは、今はtenantごとに1つ（Ticket）。型ごとのprofileにする | I1-08b |
| 3 | `createDatabase`・`openTicketStore`・`openTicketWriter`はTicketの名前のまま。Projectを加えるときに、型ごとの表・store・writerを並べる | I1-08b |
| 4 | §1の表のI1-08c〜e | 各delta |

## 6. 依存差分

なし（lockfileの差分もない）。

## 7. 安全上の残余リスク・未検証

- **振る舞いの同一性は試験で確かめた範囲:** 既存の115件と、§3の比較の要求。ログのrouteの文字列は、Ticketでは今までと同じ。
- **2つ目の型は代役:** 実際の第二の型（Project）は、I1-08bで試す。この記述の形で足りない物（例: 型ごとの書込みの業務規則、別の表のreceipt）は、そこで分かる。
