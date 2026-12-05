# I1-08c | 既存ホストの認可とのAND合成、差異の記録、比較の報告

- 実施日: 2026-12-05 JST
- ブランチ: `i1/08c-shadow-and`（main `186f92b`の上）
- 受入: 05 §2（AND合成、ORしない、差異はレビュー）。Projectで、I02（一覧は既存の拒否にも影響されない）とI10（既存ホストのデータの変更は、その主体だけを古くする）
- 関係: I1-08の分割（[I1-08a](I1-08a-host-resource-types.md) §1）の3つ目、ADR-045（proposed）、ADR-044、引継ぎ: [I1-08b](I1-08b-workspace-project-fixture.md) §7 #1
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite 3.54.1）、pnpm 12.23.0、TypeScript 6.0.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/src/host-authz.mjs`（新規） | 既存ホストの認可の代役（projectごとのmember: viewer / editor）。<br>・1行への判定`check`と、同じ読取りの規則の一覧の条件`listClause`。<br>・規則はproject policyとわざと違えた（§2） |
| `src/shadow.mjs`（新規） | 比較の報告`compareAccess`（tenantの全行で、AccessKitと既存ホストが許す行と差異。読取りでは、各側の一覧の形と行の判定の一致） |
| `src/host.mjs` | 型に`hostAuthorization`があれば、AND合成する。<br>・単体の読取りは最終確認で合成する。<br>・一覧はSQLの条件で合成する。<br>・更新はtransactionの再確認で合成する。<br>・判定が違えば`shadow_diff`をログに出す |
| `src/plan-sql.mjs` | `pageQueryOf`が任意の`host`（ホストが書いたSQLと束縛値）を受ける。planのWHEREとANDで結び、filter・ORDER BY・LIMITの前に置く |
| `src/db.mjs` | 表`project_members`。<br>・行は追加と削除だけ。<br>・追加・削除のたびに、その主体のepochを同じ文で進める。<br>・`createDatabase`は`projectMembers`を受ける |
| `src/resources.mjs`・`src/projects.mjs` | descriptorの任意の`hostAuthorization`（検査を含む）。`projectResource`が受ける |
| `test/shadow.test.mjs`（新規、8件） | §4 |
| ADR | ADR-045（proposed）を追加。READMEを更新した |

製品パッケージは変えていない。`hostAuthorization`のない型（Ticket、I1-08bのProject）の経路は変わらない。既存の127件は、変更なしでpassする。

## 2. 既存ホストの代役の規則

- **前提:** 有効で、workspaceの有効なmemberでなければ拒否する。
- **読取り:**
  - maintainerは全projectを読める。
  - humanのmember（とreporterのservice）は、workspace公開のprojectを読める。
  - projectのmember（viewer・editor）は、そのprojectを読める。
- **更新:**
  - archivedのprojectは更新できない。
  - maintainerは、それ以外の全projectを更新できる。
  - projectのeditorは、そのprojectを更新できる。
- **fieldは扱わない:** 投影と更新のfieldは、AccessKitの判定が決める。

project policy（ADR-044）との主な違いは次のとおり。

| 違い | AccessKitだけが許す | 既存ホストだけが許す |
|---|---|---|
| leadだが、projectのmemberでない（privateのproject） | 読取り・更新 | — |
| guestがleadで、projectのmemberでない | 読取り | — |
| projectのviewer・editorだが、leadでない | — | privateの読取り、editorの更新 |
| reporterとactiveでないworkspace公開のproject | — | 読取り |

## 3. 合成と記録（ADR-045）

| 経路 | 合成 | 差異の記録（`shadow_diff`） |
|---|---|---|
| 単体の読取り（GET、一覧の各行、receiptの項目、更新の応答の項目） | 最終確認で、epochとversionを確かめた後に、読み直した行と今のsnapshotで`check`。allow以外なら404（receiptと更新の応答では項目を出さない） | AccessKitがallowで`check`がallow以外。または、AccessKitが行への判定で拒否し、loadした行への`check`がallow。receiptの項目と更新の応答の項目も同じ（PR #28のレビューで追加） |
| 一覧 | `listClause`を、planとANDでLIMITの前に置く | 行ごとには出ない（SQLで合成済み）。一覧の差異は比較の報告で見る |
| 更新 | transactionの再確認で、AccessKitと`check`の両方。どちらかが拒否すれば`denied`（再試行の後に404）で、何も書かない | transactionでAccessKitがallowで`check`が拒否。または、AccessKitが判定の段階で拒否し、`check`がallow |

- **ログの項目:** type、resourceのID、主体のID、action、AccessKitの結果（`allow`か理由コード）、既存ホストの結果。値は出さない。
- **error:** `check`の例外や不明な値は`error`で、拒否になる。`listClause`のない一覧は404（`host_condition`）。
- **一覧の形の不一致:** `listClause`と`check`が違えば、一覧の行が単体の経路で拒否され、ページ全体が503になる（部分的なページは出さない）。

## 4. 検証

| コマンド | 結果 |
|---|---|
| `node --test examples/reference-host/test/`（合成を加えた後、`shadow.test.mjs`を加える前） | 127 tests / pass 127 |
| `node --test examples/reference-host/test/` | 134 tests / pass 134 |
| `node --test examples/reference-host/test/`（PR #28のレビューの修正の後） | 135 tests / pass 135 |
| `pnpm test`（typecheck、check:generated、check:boundariesを含む） | 393 tests / pass 393 / fail 0（I1-08bの386件に、§4の7件を加えた） |
| `pnpm test`（PR #28のレビューの修正の後） | 394 tests / pass 394 / fail 0 |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | ok |

`pnpm run package:check`と`pnpm run bench`は実行していない。製品パッケージは変えていないため。

| 試験（`test/shadow.test.mjs`） | 内容 |
|---|---|
| 比較の報告 | 5つの主体の読取りで、両方・AccessKitだけ・既存ホストだけの行が、手で求めた期待どおり。<br>・各側の一覧の形と行の判定が一致する。<br>・更新の報告（memberは両方1件、既存ホストだけ1件。件数は`allow` 1・`NO_GRANT` 6・`MANDATORY_DENY` 1）。値を含まない |
| 単体の読取り | 5つの主体×8件で、両方が許すときだけ200。<br>・差異（AccessKitだけ・既存ホストだけ）は、それぞれ1件の`shadow_diff`。一致したときは出ない。<br>・差異の404は、存在しないIDの404と同じ本文のキー。ログに値はない |
| 一覧 | 5つの主体の全ページ（limit 2）が、両方が許す行と同じ。<br>・最後のページ以外は満杯（片方だけが許す行は場所を取らない）。<br>・ページの拒否も差異のログもない |
| 更新 | 既存ホストだけが許す（editor）→404と差異。<br>・AccessKitだけが許す（lead）→transactionで`denied`、404と差異。<br>・両方が拒否（archived）→差異なし。<br>・どれもversionは変わらず、eventもない。<br>・両方が許す（leadでeditor）→確定し、応答の項目も合成して読む |
| ORにしない | 既存ホストがprivateのprojectのeditorにしても、AccessKitが拒否すれば、読取りも更新も404。<br>・`project_members`の変更は禁止（追加と削除だけ）。<br>・その主体のepochだけが進む。その主体の旧cursorは400、他の主体のcursorは続けて使える |
| 更新の応答とreceipt（PR #28のレビュー） | 既存ホストが更新は許し、読取りは拒否する（p-07）。<br>・確定し、応答は項目のないreceiptで、読取りの差異が1件。<br>・同じ操作の再送もreceiptから答え、項目は出さず、差異が1件。ログに値はない |
| 既存ホストのエラー | `check`の例外は、AccessKitがallowでも404で、差異は`error`。一覧はページ全体が503。<br>・不明な値（`'maybe'`）も`error`。<br>・`listClause`がなければ一覧は404（`host_condition`） |
| 条件と行の判定の一致 | 8つの主体（human・service、role 0〜2個）と無効なmemberの計9主体、64件のproject（visibility × archived × status × lead）、projectのroleは行ごとに変える。<br>・読取りで、AccessKitのplanのSQLと`authorize`、`listClause`と`check`が同じ行を選ぶ。<br>・無効なmemberには、どちらも何も許さない |

## 5. 欠陥注入

ソースの1か所ずつを壊し、`test/shadow.test.mjs`と`test/project.test.mjs`を実行した（実行後に元に戻した）。

| 壊した箇所 | 結果 |
|---|---|
| 最終確認で、既存ホストの拒否を無視する（OR相当） | fail 2 |
| 更新のtransactionで、既存ホストの拒否を無視する | fail 1 |
| 一覧で、既存ホストの条件を渡さない | fail 1 |
| `pageQueryOf`が、既存ホストの条件を捨てる | fail 1 |
| `pageQueryOf`が、planと既存ホストの条件をORで結ぶ | fail 2 |
| 既存ホストの条件で、projectのmemberを忘れる | fail 4 |
| 既存ホストの判定で、archivedを見ない | fail 1 |
| 既存ホストの判定で、viewerにも更新を許す | fail 1 |
| AccessKitが読取りを拒否したときの差異を記録しない | fail 1 |
| 既存ホストのエラーをallowとして扱う | fail 1 |
| `project_members`の追加で、epochを進めない | fail 1 |
| 報告で、AccessKitだけ・既存ホストだけを入れ替える | fail 1 |
| receiptの項目の読取りで、差異を記録しない（PR #28のレビューの修正の後） | fail 1 |
| 更新の応答の項目の読取りで、差異を記録しない（同） | fail 1 |

## 6. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | `shadow_diff`の件数（type・action・向きごと）と、`host_condition`・既存ホストの`error`を運用指標に出す（今はログだけ） | I1-08d |
| 2 | Gateの報告に、比較の報告（主体ごとの差異の件数と、一覧の形の一致）を含める | I1-08e |
| 3 | 実際の既存ホストの認可を棚卸しし、代役の規則と置き換える（05 §2「実際の導入前に最新HEADと関連経路を棚卸し」）。このリポジトリの外の作業 | 導入の前（POの判断） |

## 7. 依存差分

なし（lockfileの差分もない）。

## 8. 安全上の残余リスク・未検証

- **代役は実際の既存ホストではない:** 規則は比較の仕組みを試すための物。実際の既存ホストの認可（とそのSQLの形）は、導入の前に棚卸しする。
- **一覧の行ごとの差異は出ない:** 一覧ではSQLで両方を合成するので、片方だけが許す行は、ログに現れない。比較の報告で見る。
- **差異の記録の量:** 要求ごとに出る。件数が多いときの間引きや集計は、指標（I1-08d）で扱う。
- **既存ホストの条件はホストが書くSQL:** 文字列であることだけを確かめる。要求の値は入らない（束縛値だけ）。条件と行の判定の一致は、比較の報告と試験で確かめる。
- **既存ホストの判定は別の接続:** `check`は、読取り専用の別の接続でcommit済みの状態を読む。更新のtransactionの中でも、他の接続はcommitできないので、同じ状態である。既存ホストのデータの変更はepochを進めるので、最終確認とtransactionの再確認で古いと分かる。
- **単一process:** 試験は1つのprocessで行った。
- **ADR-045はproposed:** 採否はPOが決める。
