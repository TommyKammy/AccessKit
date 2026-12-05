# I1-01 | 参照SQLite host（tenant/role snapshot・単体read）

- 実施日: 2026-12-05 JST
- ブランチ: `i1/01-reference-sqlite-host`（main `18d16ea`の上）
- 受入: I01（実DBでtenant分離。別tenantの行も、その存在も開示しない）
- 範囲（backlog）: tenant/role snapshot、単体read（I0-01を拡張）
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite）、pnpm 12.23.0、fast-check 4.10.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/src/db.mjs` | ディレクトリの表（`tenants`・`principals`・`memberships`・`role_assignments`）を加えた。ticketのtenantは外部キー。triggerで、主体の変更と同じ文でepochを進める。epochは減らせない。主体とmembershipは削除できない。`createDatabase(path, { tickets, tenants, principals })`。`openReadWrite`（外部キーを有効にした接続） |
| `src/directory.mjs` | メモリ上のディレクトリを、DBのディレクトリ（`openDirectory`）に置き換えた。snapshotはtenantごとに1つのSELECT文で作る。sessionはloginのときに1つのtenantに束縛する。管理の操作（`update`・`addMembership`・`bumpTenantPolicyEpoch`）は1つのtransactionで行う。`principalRecords`は、I0の1-tenantの主体の形から変換する |
| `src/host.mjs` | epochを、sessionのtenantで引く。期限のtimerは、応答が終わったら解除する（E1-04の引継ぎ #2） |
| `test/tenant.test.mjs`（新規、5件） | I01: 2つのpolicy tenantと、policyのないtenant。tenantごとにroleの違う主体。tenantをまたいで同じID。DBの規則。tenantのpolicy epoch。期限のtimer |
| `test/directory.property.test.mjs`（新規、1件） | directoryの性質試験（モデルとの照合、epochの移動、失敗の原子性） |
| `test/host.test.mjs`・`test/gate.test.mjs` | 新しいディレクトリのAPIに合わせた（試験の内容は変えていない） |
| ADR | ADR-032（proposed）を追加し、一覧とREADMEを更新した |

製品package（`packages/`）のコードと公開APIは変えていない。新しい依存はない。

## 2. 仕様（ADR-032）

**ディレクトリとsnapshot**

- `PrincipalSnapshot`は、常に1つのtenantについて作る。
  - 中身は、そのtenantでのmembership・role、主体の`kind`・`active`、epochである。
  - 1つのSELECT文で読むので、同じcommit済みの状態から来る。
- membershipのないtenantには、snapshotもepochもない。sessionを作れず、実行中なら拒否になる。

**session:** loginのときに、1つのtenantに束縛する。requestはtenantを指定しない。

**ticket:** `(tenant_id, id)`で引く。別tenantの行は読まないので、存在しないIDと同じ応答になる。

**epoch:** `t<tenant policy epoch>.p<principal epoch>`。DBのtriggerが、次の変更と同じ文で主体のepochを進める。

- 主体の`kind`・`active`
- membershipの追加・`active`
- roleの追加・削除

**DBが守る規則:**

| 規則 | 実装 |
|---|---|
| principal IDは種別をまたいで一意（ADR-014） | `principals`の主キー |
| 主体・membershipは削除しない（epochの値が別の状態に再び使われない） | `BEFORE DELETE`のtrigger |
| 主体・membershipの鍵は変えない。roleは追加・削除だけ | `BEFORE UPDATE`のtrigger |
| epochは戻らない | `BEFORE UPDATE OF epoch`・`policy_epoch`のtrigger |
| 行はあるtenantに属する。roleはあるmembershipに属する | 外部キー（接続ごとに`PRAGMA foreign_keys = ON`） |

**保存値からsnapshotへの変換規則（I0-01 #3）**

| 保存値 | snapshot |
|---|---|
| boolean（0/1） | `true`・`false` |
| 整数 | 安全な範囲ならnumber。範囲外はBigIntのまま（`INVALID_INPUT`） |
| NULLの属性 | キーを入れない（欠落） |
| version | 10進の文字列 |
| role | tenantごと、名前の順 |

## 3. 検証

| コマンド | 結果 |
|---|---|
| `pnpm test`（typecheck、check:generated、check:boundariesを含む） | 252 tests / pass 252 / fail 0（E1-04の246件に6件を加えた） |
| `node --test examples/reference-host/test/`（3回続けて） | 3回とも24件pass |
| directoryの性質試験（`AK_SEED=7`、`AK_RUNS=20000`） | どちらもpass（20,000 runは約51秒） |
| `pnpm run package:check` | ok（製品packageは変えていない） |
| レビューの修正後の`pnpm test` | 253 tests / pass 253 / fail 0（REPLACEの試験1件を加えた）。参照ホストの試験は25件 |

`pnpm run bench`は実行していない（製品packageのコードを変えていないため）。

| 試験 | 内容 |
|---|---|
| I01 行列（`tenant.test.mjs`） | 3つのtenant（org-a・org-bはpolicyあり、org-cはなし）のすべてのsession（10）×要求するID（5）で、50件を確かめた。<br>・状態と本文は、手で書いたpolicyのモデル（tenantごと）と一致する。<br>・どの応答とログにも、別tenantの行の値がない。<br>・自分のtenantに行のないIDは、存在しないIDと区別できない（状態、本文の鍵とcode、ヘッダーと長さ、ログのevidenceと結果が、すべて同じ）。<br>・ログにtenant・主体のIDがない。<br>結果: 配送15件、別tenantの値0件、存在の手掛かり0件、policyとの不一致0件 |
| tenantごとのsnapshot | 同じ主体（org-aでemployee、org-bでadmin）が、sessionのtenantのroleで読む。<br>・membershipのないtenantには、snapshot・epoch・sessionがない。<br>・membershipが2つある主体は、tenantを指定しないとsessionを作れない。<br>・一方のtenantでmembershipが無効でも、他方には影響しない（無効の側は`INACTIVE`） |
| DBの規則 | 次のことを、SQLで直接確かめた。<br>・principal IDの重複（種別違い）、主体・membershipの削除、鍵の変更、roleの更新、epochを戻す変更は、DBが拒否する。<br>・存在しないtenant・membershipへの行・roleも、DBが拒否する。<br>・roleの追加・削除、membershipの追加・無効・有効、主体の無効・有効は、その主体のepochだけを進め、ほかの9つのsessionのepochは変わらない。<br>・途中で失敗する管理の操作（flagを書いた後、roleの重複で失敗する）は、何も変えない。<br>・あるtenantでroleを変えると、その主体の両方のtenantのepochが変わる。roleは、変えたtenantのものだけが変わる |
| REPLACEによる書換え（PR #18のレビュー） | tenant・主体・membershipに対する`INSERT OR REPLACE`・`REPLACE INTO`・UPSERT、tenantの削除の8通りを、参照ホストの接続（`recursive_triggers`有効）とSQLiteの既定の接続（無効）の両方で送った。<br>・16件すべてをDBが拒否した。<br>・すべての（主体、tenant）のepochとsnapshotは変わらない。<br>修正前は、レビューの例（主体を無効にしてepochを保つ）とtenantのpolicy epochを1に戻す書込みが通ることを、一時DBで再現した |
| tenantのpolicy epoch | org-bのpolicy epochを進めると、org-bのsessionだけが1回取り直す。org-aのsessionは取り直さない。<br>org-aのmembershipを無効にすると、次のrequestで取り直して`INACTIVE`の404になる。org-bのsessionは200のまま |
| 期限のtimer | 期限600秒のhostに20件のrequestを送っても、timerが残らない |
| directoryの性質試験 | ランダムなtenant・主体・membership・roleに、ランダムな管理の操作（失敗するものを含む）を加えた。各段階で、次のことを確かめた。<br>・すべての（主体、tenant）のsnapshotが、モデル（試験側で独立に書いた）と一致する。<br>・内容が変わったsnapshotは、epochも変わる。<br>・epochは、前の値に戻らない。<br>・操作が触れていない主体・tenantのepochは変わらない。<br>・失敗した操作は何も変えない。<br>shared in-memoryのSQLiteで、既定の2,000 runが約5秒 |
| 既存の試験 | `host.test.mjs`（15件）・`gate.test.mjs`（2件）は、新しいディレクトリでもそのまま通る（gate testは1,944件で、漏えい0、未検査配送0） |

## 4. 試験が欠陥を検出すること

参照ホストのソース（db・directory・host）に、19通りの欠陥を1つずつ入れた。参照ホストの試験（性質試験は`AK_RUNS=300`）を実行した。

**結果: 18通りで試験が失敗した。**

| 区分 | 欠陥 |
|---|---|
| tenant分離 | ticketの検索をtenantで絞らない。roleを全tenantから集める。membershipを任意のtenantから取る |
| epoch | 主体の部分を落とす。tenantの部分を落とす。hostが別のtenantのepochを引く |
| snapshot・session | membershipのflagを無視する。membershipのないtenantでsessionを作る |
| 管理の操作 | transactionの外で書く。roleを書く前にmembershipを確かめない |
| trigger | roleの追加・削除、membershipの追加・変更、主体の変更でepochを進めない。membershipを削除できる。epochを戻せる |
| host | 期限のtimerを解除しない |

**最初の実行で残った3通り:**

- **transactionの外で書く:** 存在の検査が書込みの前にあるので、ほとんどの失敗は何も書かない。途中で失敗するのは、roleが重複したときだけである。この場合を、DBの規則の試験に加えた。
- **membershipの追加でepochを進めない:** 新しいmembershipには古いsnapshotがないので、安全の上では必要ない。ADR-016（membershipの変更でepochを進める）の規則として、DBの規則の試験に加えた。
- **外部キーのpragmaを外す:** 等価な変更である。`node:sqlite`は外部キーを既定で有効にする（`enableForeignKeyConstraints`）。そのため、試験は失敗しない。pragmaは、この既定に依存しないために残した。

前の2通りは、試験を加えた後に再実行し、試験が失敗することを確かめた。

**レビューの修正で加えた欠陥（3通り、すべて失敗した）:** 挿入を1回に限る3つのtriggerを外す。tenantの削除を拒否するtriggerを外す。書込みの接続の`recursive_triggers`を外す。

## 5. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | 更新・失効のtransaction（ticketのversion、二層epochの競合、write constraints）。この記録の管理の操作は合成で、競合を試していない | I1-04 |
| 2 | 一覧（限定query plan）でも、tenantで絞ってからLIMIT・countする | I1-02 |
| 3 | 主体のepochはtenantをまたいで1つなので、あるtenantの変更で、同じ主体の別tenantのsessionが1回取り直す。epoch粒度の計測（I10）で、取り直しの率を見る | I1-04 |
| 4 | 参照ホストの`no_policy`・`host_error`（enforceReadの外の拒否）を、運用指標に出す（E1-03の引継ぎ #3）。ホストが送る名前とラベルを決める必要があるので、このIssueでは扱わない | I1-08（Gate）までに |
| 5 | 参照ホストのwriteのroute（E1-04の引継ぎ #1） | I1-04 |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 6. 依存差分

外部依存の追加はなく、lockfileの差分もない。

## 7. 安全上の残余リスク・未検証

- **時間による手掛かり:** 別tenantの行と存在しないIDは、SQLの主キーの検索で同じ経路を通る。応答時間の差は測っていない。
- **管理の操作は合成:** `update`などは、試験のための合成の管理である。ホストの実際の管理画面・PAP・認可はI1-04・I1-06で扱う。
- **SQLの文字列:** 参照ホストのSQLは、固定の文と束縛変数だけである。動的なqueryはI1-02で扱う。
- **単一プロセス:** 複数のprocess・接続からの同時の書込みは試していない（I1-04）。
- **ticketのREPLACE:** ticketsの行は、REPLACEで`version`を戻せる。resource versionの規則（戻らない、再使用しない）はI1-04の更新で扱う。I1-01の参照ホストはticketを書かない。
- **主体のepochの粒度:** あるtenantでの変更が、同じ主体の別のtenantのsessionを1回取り直させる（答えは変わらない）。
- **認証は合成:** sessionはメモリ上の乱数tokenである。実際の認証はG1で扱う。
- **ADR-032はproposed:** 採否はPOが決める。
