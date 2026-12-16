# I3-03c | versionとepochの確認を1か所にまとめる

- 実施日: 2026-12-16 JST
- ブランチ: `i3/03c-recheck`（main `743c54b`の上）
- 位置付け: 改善計画 段階2の6（開発プロセスの改善）。関係するINV: INV-11（epoch/version変更後の古い判定で返却・commitしない）
- 背景: 判定の後の確認（判定した行が同じversionのままか、主体のepochが変わっていないか）は、経路ごとに書かれていた。
  - `pg-list.mjs`: batchedのページ、per_rowの1件の読取りとページ、epoch
  - `pg-shadow.mjs`: dualの読取り
  - policy epochの判定（`startsWith(\`t${policyEpoch}.\`)`）は4か所（`pg-list.mjs`に2か所、`pg-shadow.mjs`、`pg-compare.mjs`）
  - 同じ比較が少しずつ違う形で書かれていると、1か所だけ直し忘れたり、1か所だけ弱くなったりしても気づきにくい。
- 受入:
  - 確認を1つのmoduleにまとめ、どの経路もそれを通す。答えと文の数は変えない。
  - 既存の欠陥の一覧（I3-03b）が、まとめた後も同じ数を検出する。
  - まとめた処理そのものへの欠陥も検出できる。
  - 依存を増やさない。
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Kysely 0.29.9、pg 8.23.1（試験だけ）、PostgreSQL 17.12（公式イメージ、I3-01aと同じdigest）
- 追記（I3-04b、2026-12-16）: `pg-recheck.mjs`は、製品の`@accesskit/plan-kysely/list`（`src/list.ts`）に移した（ADR-055 P2、[I3-04bの記録](I3-04b-list.md)）。§4の8件の欠陥は、`src/list.ts`を対象に書き直し、最初に束ね直す（`scripts/faults/I3-03c.mjs`）。以下は2026-12-16の時点（I3-03c）の記録である

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/plan-kysely/test/pg-recheck.mjs`（新規） | `policyHolds`、`rowsChanged`、`epochConfirmed`（§2） |
| `pg-list.mjs` | batchedのページ、per_rowの1件とページ、epochの確認、policyの判定を、上の3つで書き直した |
| `pg-shadow.mjs` | dualの読取りの確認、AccessKitの判定の前のpolicyの判定 |
| `pg-compare.mjs` | policyの判定 |
| `recheck.pg.mjs`（新規、2件、`pnpm run test:postgres`） | まとめた処理の約束（§3） |
| `scripts/faults/I3-03c.mjs`（新規、8件） | まとめた処理への欠陥（§4） |
| `scripts/faults/I3-02a.mjs`・`I3-02b.mjs`・`I3-03a.mjs` | 書き直した行に当たる欠陥の置き換えを、新しいコードに合わせた（§4） |
| `test/scripts/fault-injection.test.mjs` | 一覧のidにI3-03cを足した |
| I3-02a・I3-02b・I3-03aの記録 | 欠陥の置き換えを書き直したことを追記 |
| ADR-016、`docs/adr/README.md` | I3-03cの根拠の1行 |

製品パッケージ、契約、fixtureは変えていない。依存も増やしていない（lockfileの変更なし）。

## 2. まとめた処理（`pg-recheck.mjs`）

| 関数 | 何をするか |
|---|---|
| `policyHolds(snapshot, policyEpoch)` | snapshotのaccess epoch（`t<tenantのpolicy epoch>.p<主体のepoch>`）が、使っているpolicyを読んだときのpolicy epochのものか |
| `rowsChanged(t, { tenantId, rows, filters })` | 判定した行（`{ id, version }`）を1つの文で読み直し、どれかが変わったか。変わったとは次のどれか。<br>・消えた（他のtenantの行もRLSで見えないので、消えたとみなす）<br>・versionが違う<br>・ページのfilterに合わなくなった<br>行がなければ文を出さない |
| `epochConfirmed(t, { tenantId, principalId, accessEpoch, policyEpoch })` | 主体のsnapshotを読み直す（行の確認の後の文）。返す値は次のどれか。<br>・`held`: access epochが同じ<br>・`policy_changed`: `policyEpoch`が渡され、tenantのpolicy epochが動いた<br>・`changed`: それ以外（roleの削除、membershipの変更、主体がtenantにいない） |

経路の側は、次の2つを決める。
- 何を確かめるか。
  - batchedはページの全行を1つの文で確かめる。
  - per_rowは1行ごとに1つの文で確かめる。N件の単独の読取りと同じ文の数を保つためで、文の数は`list.pg.mjs`の試験が見ている。
  - dualの読取りは1行を確かめる。
- 変化をどう扱うか。
  - 一覧は、もう1回だけ試す。それでも変わっていれば`stale`、policyが変わっていれば`policy_changed`で拒否する。
  - dualの読取りは、もう1回だけ試し、それでも変わっていれば`not_found`。

そのため、欠陥の一覧は、今も1つの経路の確認だけを外せる。

**まとめなかったもの:**
- **更新（`pg-host.mjs` updateTicket）:** 主体・tenant・ticketを先にlockし（FOR SHARE、FOR UPDATE）、lockの下で比べる。比較と書込みの間に変わるものがないので、判定の後の確認ではない。
- **shadowの一覧のversionの門:** 比べる行を選ぶだけで、何も拒否しない。

**文の形の違い:**
- dualの読取りの行の確認は、`select version from tickets where … id = $n`から、`rowsChanged`の`select <列> … id = any($n)`に変わった。1つの文であることは同じ。
- per_rowの1件の確認とページの確認も、同じく`id = any`の形になった。行ごとに1つの文であることは同じ。
- 割込みの道具（I3-03a）の`readsRow`は、`id = any(...)`を、その値のIDだけを読む文として扱う。

## 3. 試験（`recheck.pg.mjs`、2件）

このホストでは、ticketは消えず、変更のたびにversionが進む（`pg-host.mjs`のtrigger）。そのため、次の2つは経路の試験では起きない。
- 消えた行
- 判定したversionのままfilterに合わなくなった行

確認はそれでも両方を「変わった」と扱う。そうでないホストのためである。経路の試験（list、shadow、interleave）では、この約束は確かめられない。そこで、関数を直接呼んで確かめる。

| 試験 | 確かめること |
|---|---|
| `rowsChanged` | 行がないときは文を出さない。行がいくつでも文は1つ。変わっていない行。versionが進んだ行。versionは同じでfilterに合わない行。tenantにない行。他のtenantの行（RLSで見えない） |
| `epochConfirmed` | `held`。roleを削除すると`changed`。policyを有効にすると、使っているpolicy epochを渡せば`policy_changed`、渡さなければ`changed`。membershipを消した主体と、他のtenantの主体は`changed`（`held`ではない）。`policyHolds`はpolicy epochを前方一致で比べない（`t12.`は`t1.`に一致しない） |

## 4. 欠陥注入

### 既存の一覧

`pnpm run faults -- --all --allow-dirty`を、書き直した後のコードで走らせた（`--allow-dirty`は、試験の対象のファイルをcommitしていない状態で走らせるため）。

| 一覧 | 書き直した欠陥 | 結果 |
|---|---|---|
| I3-02a | dualの読取りの確認（epoch）、dualの読取りの確認で行のversionを見ない（2件） | 19件を検出、等価1件（I3-03bと同じ） |
| I3-02b | policyのepochを確かめない（1件） | 11件を検出（同じ） |
| I3-02c | なし | 5件を検出（同じ） |
| I3-02d | なし | 18件を検出（同じ） |
| I3-03a | 一覧の確認とdualの読取りの確認（9件） | 12件を検出、等価1件（同じ。下の1件を直した後） |

**直した1件（I3-03a「一覧のpolicyの確認を2つとも外す」）:**
- 最初の書き直しでは、見逃しになった。
  - 2つ目のpolicyの確認は、`epochConfirmed`の中（`policyEpoch`を渡したときの`policy_changed`）に移っていた。
  - そのため、`pg-list.mjs`の`if (epoch === 'policy_changed') return …`だけを外しても、確認は残っていた。2回目の試みでも`policy_changed`が返り、`stale`で拒否された。
- 元の欠陥（policyの確認を2つともなくす）と同じにするには、`epochConfirmed`の呼出しから`policyEpoch`を外す必要がある。欠陥の置き換えをそう直し、検出した（3件失敗）。

### まとめた処理への欠陥（`scripts/faults/I3-03c.mjs`、PostgreSQLの試験すべて）

| 欠陥 | 結果（失敗した試験） |
|---|---|
| 行の確認でversionを見ない | 検出（7） |
| 行の確認でfilterを見ない | 検出（1、`recheck.pg.mjs`） |
| 消えた行を変わっていないとみなす | 検出（1、同） |
| 行を読み直さない | 検出（8） |
| epochの確認でepochを比べない | 検出（7） |
| 主体が消えたら`held`とする | 検出（1、`recheck.pg.mjs`） |
| `policy_changed`を返さない | 検出（1、同） |
| policyのepochを確かめない | 検出（6） |

8件中8件を検出した。

**`recheck.pg.mjs`がない状態での結果:** 最初は`recheck.pg.mjs`なしで走らせた。そのときは、次の4件を見逃した。
- filterを見ない
- 消えた行
- 主体が消えたら`held`
- `policy_changed`を返さない

見逃した理由は次のとおり。
- 前の3件: このホストでは起きない状態に当たる（§3）。
- 最後の1件: 一覧では、2回目の試みの最初のpolicyの確認が同じ`policy_changed`を返すので、1つの変更では答えが変わらない。

関数を直接呼ぶ試験を足したのは、このためである。

## 5. 検証

| コマンド | 結果 |
|---|---|
| `pnpm test` | 515件中515件pass、boundaries ok |
| `pnpm run test:postgres` | 80件中80件pass（I3-03cの2件を含む） |
| `interleave.pg.mjs`（3回） | 3回とも6件中6件pass |
| `pnpm run faults -- --all` | §4 |
| `pnpm run package:check` | exit 0 |
| `pnpm audit` | 既知の脆弱性なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1/`） | 29件中29件OK |

## 6. 引継ぎ

- **新しい経路:** 判定の後に答える経路を足すときは、`rowsChanged`・`epochConfirmed`で確かめる。比較を自分で書かない。
- **段階2は、これで終わる。** 次は段階3（参照コードを製品パッケージに上げる、ADRの棚卸し）。`pg-recheck.mjs`は、上げるときの候補の1つ。

## 7. 安全上の残余リスク

- **まとめたことで、1か所の欠陥がすべての経路に及ぶ。**
  - `pg-recheck.mjs`への欠陥8件はすべて検出する（§4）。ただし、検出できるのは、試験と欠陥の一覧が想定した変化の種類に限られる。
- **確かめる対象は、今も経路ごとに決める。**
  - 経路が`rowsChanged`に渡す行やfilterを間違えれば（例えば、ページの一部の行だけを渡す）、まとめた処理は正しくても確認は弱くなる。
  - I3-03aの割込みの試験と欠陥の一覧が、経路ごとに確かめている。
- **このホストで起きない状態:**
  - 消えた行、versionの進まない変更、tenantにいない主体は、関数を直接呼ぶ試験でだけ確かめている。
  - それらが起きるホストの経路を通しての確認は、まだない。
