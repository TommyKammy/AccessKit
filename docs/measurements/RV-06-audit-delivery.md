# RV-06 | 監査の配送: Retracedのsinkは既定でhttpsとし、各イベントを確かめる。中止済みのworkerはclaimしない（DOC-17 R-08、R-09）

- 実施日: 2026-12-20 JST
- ブランチ: `fix/rv-06-audit-delivery`（main `7129fd7`の上）
- 位置付け: [DOC-17](DOC-17-review-findings.md) §5.1の決定の、P2の直しの3つめ（R-08、R-09）。P2なので、レビュアーの再確認は頼まない（DOC-16 §4.1の4）
- 関係: ADR-043（監査のportとRetracedのadapter）、ADR-057（`@accesskit/audit-kysely`のoutbox配送）、ADR-010
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Docker Engine 28.4.0、PostgreSQL 17

## 1. 問題

独立レビュー（[報告](../review/v0.1-independent-review-report.md)）のR-08とR-09。DOC-17 §3.1で確かめた。

- **R-08:** `@accesskit/audit/retraced`の`createRetracedSink`は、`baseUrl`に既定で平文の`http://`を許していた（publisherのtokenとイベントが暗号化されずに流れうる）。また、`deliver`は`validateAuditEvent`を通さずに送っていた。outboxの経路（`audit-kysely`の`enqueueAuditEvent`と送る前、参照ホストの`audit.mjs`の送る前）は確かめるが、ホストがsinkを直接呼べば、確かめていない値がそのまま送られた。
- **R-09:** `@accesskit/audit-kysely`の`deliverOnce`は、ホストのsignalが既に終わっていてもclaim（`attempts + 1`）とsinkの呼出しをした。中止したworkerが、試行の回数を1つ使い、送信を始めていた。

## 2. 変更範囲

| ファイル | 中身 |
|---|---|
| `packages/audit/src/retraced.ts` | 新しい選択肢`allowHttp?: boolean`（既定false）。既定では`https://`のbase URLだけを受け付け、`http://`は`allowHttp: true`のときだけ。`deliver`の入口で`validateAuditEvent`を呼び、`ok`でなければ要求を出さずに`rejected / invalid_event`。送るのは確かめた写し（freezeしたもの） |
| `packages/audit-kysely/src/index.ts` | `deliverOnce`は、signalが既に終わっていればclaimせずにundefinedを返す。claimの間に終わったら、sinkを呼ばずにclaimを返す（`released`、理由`aborted`） |
| `packages/audit/test/retraced.test.mjs`、`packages/audit-kysely/test/outbox.test.mjs` | 試験（§4）。mockのhttpを使う既存の試験は`allowHttp: true`を明示した |
| `examples/reference-host/test/audit.test.mjs`、`examples/reference-host/retraced/i09.integration.mjs` | 手元のmock・手元のRetracedはhttpなので、`allowHttp: true`を明示した |
| `scripts/faults/RV-06.mjs`（新規）、`test/scripts/fault-injection.test.mjs` | 欠陥注入（§5） |
| `docs/adr/ADR-043-audit-port-and-retraced-adapter.md`、`ADR-057-promoting-postgresql-outbox.md`、`docs/adr/README.md` | 両ADRの「RV-06で改めたこと」、行の証跡 |

契約（contracts/11）と`AuditSink`のportは変えていない。`RetracedSinkOptions`に任意の`allowHttp`を足した（公開の型の追加）。`http://`のbase URLで作っていたホストは、`allowHttp: true`を足さなければ作成時に`TypeError`になる。

## 3. 実装

**Retracedのsink（R-08）**

| base URL | 前 | 後（既定） | 後（`allowHttp: true`） |
|---|---|---|---|
| `https://…` | 受け付ける | 受け付ける | 受け付ける |
| `http://…` | 受け付ける | `TypeError` | 受け付ける |
| その他の形 | `TypeError` | `TypeError` | `TypeError` |

- `allowHttp`がboolean以外なら`TypeError`。エラーの文言にtokenは出ない（既存の試験の形）。
- `deliver`は、まず`validateAuditEvent(event)`を呼ぶ。`invalid`なら要求を出さずに`rejected / invalid_event`（outboxは`dead_letter`にする。ADR-057の扱いと同じ）。送るのは検査が作った写しなので、getterで読むたびに値の変わるobjectでも、確かめた値だけが送られる（元のobjectは1度だけ読む）。

**outboxの配送（R-09）**

- `deliverOnce`は、claimの前に`signal.aborted`を見る。終わっていればクエリを1つも送らず、sinkも呼ばずにundefined（「今は配送しない」）を返す。
- claimの間に終わったら、sinkを呼ばずに`release`する（`released`、理由`aborted`）。claimで1つ増えた`attempts`はそのまま残る（`release`は今までどおり期限だけを外す）。
- 送信中の中止の扱い（`released`）は変えていない。

## 4. 試験

| 試験 | 確かめること |
|---|---|
| 「RV-06 (DOC-17 R-08): https by default…」 | `http://`のbase URL（ホスト名、IPとport）と`HTTPS://`は既定で`TypeError`（tokenを出さない）。`allowHttp`が'yes'・1・nullなら`TypeError`。`https://`は既定・`false`・`true`で作れ、`http://`は`true`で作れる |
| 「RV-06 (DOC-17 R-08): deliver validates the event first…」 | 余計な項目（`decision.reason`）、日時でない`occurredAt`、`scope`のないもの、null、文字列、空の`eventId`は、要求を出さずに`rejected / invalid_event`。getterで2度目から別の値を返す`eventId`のイベントは、確かめた値で1度だけ送られ、元のobjectは1度だけ読まれる。正しいイベントは1度送られる |
| 「RV-06 (DOC-17 R-09): a signal already ended claims nothing…」 | 既に終わったsignalでは、結果はundefinedで、claimを含むクエリを1つも送らず（クエリを受けないDBで確かめた）、sinkも呼ばない。claimの間に終わったら、sinkを呼ばずに`released`（理由`aborted`）で、最後の文は`lease_until = null`の更新 |
| 既存「deliverOnce: the deadline stops a sink…」 | 既に終わったsignalで`claim_lost`を見ていた確かめを、送信中に中止し、claimを他が先に終えていた場合の`claim_lost`に替えた |

- `pnpm test`は756件（RV-05の753件に3件を足した）。`pnpm run test:postgres`は91件（変えていない）。

## 5. 欠陥注入

`node scripts/fault-injection.mjs <ID> --allow-dirty --json <file>`。各一覧のbaselineはpassした。

| 一覧 | 結果 |
|---|---|
| RV-06（新規、7件。段: build、audit.test） | 7/7を検出 |
| I3-04c（変えていない。`audit-kysely`を触る） | 27/27を検出 |

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | httpを既定で許す（直す前） | 検出 |
| 2 | allowHttpの既定をtrueにする | 検出 |
| 3 | allowHttpの型を確かめない | 検出 |
| 4 | deliverでイベントを確かめない（直す前） | 検出 |
| 5 | 確かめた写しでなく元のイベントを送る | 検出 |
| 6 | 中止済みでもclaimする（直す前） | 検出 |
| 7 | claim中の中止でsinkを呼ぶ | 検出 |

- 5は、最初の試験（getterの数の確かめだけ）では見つからないと判断し、欠陥注入を流す前に、送った`eventId`と読んだ回数を確かめる形に強めた。

## 6. 確かめたこと

| コマンド | 結果 |
|---|---|
| `pnpm test` | 756/756 pass |
| `pnpm run test:postgres` | 91/91 pass |
| `pnpm run package:check` | pass（consumerの`https://`のsinkはそのまま通る） |
| 欠陥注入 RV-06・I3-04c | §5 |
| `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256` | 29件OK |
| `git diff --check` | 問題なし |

- 本物のRetracedとの結合（`examples/reference-host/retraced/run.mjs`、I1-09）は流していない。変えたのは`i09.integration.mjs`のsinkに`allowHttp: true`を足した1か所だけである。

## 7. 安全上の残余リスク

- `allowHttp: true`はホストの選択で、本番で使えばtokenとイベントが平文で流れる。文書と型の説明に、手元の試験用と書いた。
- `https://`でも、証明書の検証はホストが渡すfetchに任せる（変えていない）。
- 中止済みでclaimしなかったイベントは、次のworkerが配送する（期限は変えない）。claimの間に中止したものは`attempts`が1つ増えたまま残る。

## 8. 次

- RV-07（R-10、R-13の`jwks.ts`）。
