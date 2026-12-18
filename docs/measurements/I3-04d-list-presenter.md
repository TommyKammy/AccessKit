# I3-04d | 一覧の行をpresenterに通す（DOC-11の実装）

- 実施日: 2026-12-18 JST
- ブランチ: `i3/04d-list-presenter`（main `e9aeca0`の上）
- 位置付け: 外部レビューの指摘H-3の実装（[DOC-09](DOC-09-external-review.md) §4.6）。G1-02dの前に置くdeltaの6つ目。
- 決定: [ADR-055](../adr/ADR-055-promoting-postgresql-references.md)の「改め案（DOC-11、2026-12-18 PO決定）」(a)〜(e)、[DOC-11の記録](DOC-11-list-protection.md)
- 関係: INV-09、INV-10、INV-11、INV-12、INV-14、INV-16、ADR-025、ADR-026、ADR-039、ADR-050、ADR-054
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Kysely 0.29.9、pg 8.23.1（試験だけ）、PostgreSQL 17.12（使い捨てのdocker container、digest固定）

## 1. 問題

`listPage`は、行ごとに`authorize`の決定を作るが、決定は捨てていた。返すのは、決定の`fields`で選んだ列の値を、そのまま入れたobjectだった。そのため、読取りのprofile（remove・mask・block）も、出力のDLPも通らなかった。保護で隠した項目でのfilterも止めず、`filterKey`はfilterの順に依っていた。

## 2. 変更範囲

| ファイル | 内容 |
|---|---|
| `packages/plan-kysely/src/list.ts` | presenterを必須にした（§3.1）。filterの検査と`filterKey`（§3.2） |
| `packages/enforcement/src/list.ts`（新規） | `listPresenterOf`（§3.3） |
| `packages/enforcement/src/index.ts` | `listPresenterOf`と型を出す |
| `packages/*/package.json` | 説明に1文ずつ足した（`exports`は変えていない） |
| `packages/plan-kysely/test/list.test.mjs` | presenterの試験を4件足し、既存の試験に`presenter`を渡した（§4） |
| `packages/enforcement/test/list.test.mjs`（新規、6件） | `listPresenterOf`の試験（§4） |
| `packages/enforcement/test/read.test.mjs` | 公開する名前の一覧に`listPresenterOf`を足した |
| `packages/plan-kysely/test/pg-list.mjs` | batchedの既定のpresenter `PLAIN_PRESENTER`（許された値をそのまま返す。per_rowの項目と同じなので、2つを比べ続けられる） |
| `packages/plan-kysely/test/list.pg.mjs` | 実PostgreSQLの試験を3件足した（§4） |
| `test/consumer/app.mjs`、`plan-kysely.ts` | consumerで`listPresenterOf`のbytesと、presenterの型を確かめる |
| `scripts/faults/I3-04d.mjs`（新規）、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（§5） |
| `scripts/faults/I3-04b.mjs`、`I3-02a.mjs` | 書き換えた行に合わせて、探す文字列を2件直した |

## 3. 実装

### 3.1 `listPage`のpresenter（DOC-11 (a)）

- `ListRequest`に`presenter: { shownFields, present, signal? }`を必須で足した。ないか形が違えば、問い合わせる前に`TypeError`にする。
- 各行の判定の直後、判定の後の確認の前に、`present({ decision, source, row })`を呼ぶ。`present`は、presenter自身をthisにして呼ぶ。
  - `source`は、判定した行の`{ type, id, tenantId, version, values }`（`@accesskit/protector-json`の`FieldSource`と同じ形）。`version`は、判定に渡したのと同じ文字列である。
  - `values`には、決定の`fields`が許す項目だけを入れる。dualのときは、`hostReadFields`も許す項目だけにする。`projectRead`は`source`にない項目を出さないので、dualのfieldの重なりは保護の後も保たれる。
- `items`には、`present`が返した`item`だけが入る。列の値をそのまま返す道はなくなった。
- `present`が`refuse`を返したら、ページを拒否する（`{ status: 'unavailable', reason: 'item_refused', row, reasonCode }`）。
  - `reasonCode`は`/^[A-Z][A-Z0-9_]{0,63}$/`に合うときだけ、そのまま返す。合わないコードと、形の違う答え（`item`のない`deliver`など）は`INVALID_PRESENTATION`にする。値がコードに紛れて出ないようにするためである（INV-14）。
  - `present`がthrowしたら、そのままrejectする（transactionはrollbackされる）。
- presenterの`signal`は、各回の初め、各行の`present`の後、cursorを作る前に見る。abortしていれば`{ status: 'unavailable', reason: 'aborted' }`で、cursorは作らない。
  - cursorを作った後にもう一度見る。abortしていればtransactionをrollbackし（cursorの記録は残らない）、`aborted`にする。
  - commitの後にもう一度見る。abortしていれば、ページもcursorも渡さない（そのcursorは誰にも渡らず、期限で消える）。
  - この2つは、PRのレビュー（Codex）の指摘で足した。cursorを作る間（digestと挿入）に締切が来ても、`ok`を返していた。
- 文の数は変わらない（`present`はSQLを出さない）。

### 3.2 filterと`filterKey`（DOC-11 (c)・(e)）

- 同じ名前のfilterを2度渡したら、`unsupported`（`filter`）にする。
- filterの項目が`presenter.shownFields`になければ、`unsupported`（`filter_not_shown`）にする。問い合わせる前に、行に依らずに決まる。planの`disclosedFields`の検査（`pageOf`の`filter_not_disclosed`）は、今までどおり後で行う。
- `filterKey`は、名前で並べ替えてから作る（参照ホストの`parseListQuery`と同じ）。前のcursorとは`filterKey`の形が変わる。

### 3.3 `listPresenterOf`（DOC-11 (b)・(d)、`@accesskit/enforcement`）

- `listPresenterOf({ protection, dlp?, signal? })`は、1つの要求のpresenterを返す。
  - `present`は、`enforceRead`の手順3〜3bと同じことをする: `draftRead`、出力のDLP（`sealWithDlp`）、`sealDraft`。`item`は`ProtectedResponse`である（INV-10）。
  - 封をした後に、signalをもう一度見る。
  - throwしない。拒否は`{ status: 'refuse', stage: 'protect' | 'dlp_output', reasonCode }`で、DLPを走らせたときは`dlp`（`DlpRecord`）も付く。scannerの契約違反などは`HOST_ERROR`、signalの中止は`ABORTED`か`DEADLINE_EXCEEDED`になる。
- `shownFields`は、`protectedSchemaOf(protection)`の項目のうち、固定値（`const`）でないものである。removeした項目はschemaになく、mask・blockした項目は固定値になる。
- DLPの予算は、presenterごとに1つ持つ。ページのすべての行と、1回のやり直しで共有する（04 §5の「/request」）。presenterを2つの要求で使い回すと、前の要求の分だけ早くblockする（緩む向きにはならない）。
- `protection`が保護のprofileでない、`dlp`があるのに`signal`がない、`dlp`が出力のscannerでない、のどれかなら`TypeError`にする（`enforceRead`と同じ検査）。

## 4. 試験

| 試験 | 件数 | 確かめたこと |
|---|---:|---|
| `plan-kysely/test/list.test.mjs`（DBなし） | 12（4件を足した） | presenterは判定の後・確認の前に呼ばれる（その時点の文は2つ）。`source`の形とversionの文字列、dualでの`values`の重なり。項目はpresenterの答えだけ。拒否は`item_refused`で、位置とコードだけ（不正なコード・形の違う答えは`INVALID_PRESENTATION`、確認の文は出さない）。Promiseの答え、throwはreject、thisはpresenter。signal（前・行の途中・確認の途中で`aborted`、cursorの文を出さない。cursorを作る間なら`aborted`でrollback、commitの間なら`aborted`）。filterの2度目・`filter_not_shown`・名前順の`filterKey`。presenterの形の誤りは問い合わせ前の`TypeError` |
| `enforcement/test/list.test.mjs`（DBなし） | 6（新規） | 同じ行・同じ決定で`enforceRead`と同じbytesと証跡（DLPあり・なし）。`shownFields`はremove・mask・blockを除く。拒否（別の行・別のversionの決定は`BINDING_MISMATCH`、型の違う値、blockの検出、blockした項目）に本文の値が出ない。予算は1つのpresenterで共有（30 KiB × 3行の3行目が`TEXT_TOO_LARGE`で、検出器に渡らない。新しいpresenterは新しい予算）。signal（`ABORTED`・`DEADLINE_EXCEEDED`、答えない検出器もsignalで切る）。planの形の誤りは`TypeError` |
| `plan-kysely/test/list.pg.mjs`（実PostgreSQL） | 16（3件を足した） | `listPresenterOf`で、20行のページの各項目が、その行の`enforceRead`（同じprofileとDLP）と同じbytes。書込みできる項目のredactは、その行で`item_refused`（`REDACT_WRITABLE`）。removeした項目でのfilterは`filter_not_shown`。presenterのDLPの最中に役割を外してcommitすると、古い判定の項目は返らない（やり直しで`empty`）。30 KiBの題の3行は3行目で`TEXT_TOO_LARGE`、2行のページと次のページは通る |

## 5. 欠陥注入

`scripts/faults/I3-04d.mjs`（25件）。段は、build（`tsc -b packages/enforcement packages/plan-kysely`）、`enforcement/test/list.test.mjs`、`plan-kysely/test/list.test.mjs`、`list.pg.mjs`（実PostgreSQL）。

- `listPage`（17件）: presenterを必須にしない、項目に値をそのまま入れる、拒否でページを拒否しない、拒否のコードを検査しない、`item`のない`deliver`を受ける、thisを渡さない、presenterを確認の後に呼ぶ、`source`の値を決定のfieldに限らない、versionを文字列にしない、`present`の後とcursorの前にsignalを見ない（2件）、cursorを作った後にsignalを見ない、その中止でrollbackしない、commitの後にsignalを見ない、隠した項目でのfilterを拒否しない、同じ名前のfilterを受ける、filterを並べ替えない。
- `listPresenterOf`（8件）: 出力のDLPを通さない、DLPのblockで拒否しない、予算を行ごとに作る、固定値の項目も`shownFields`に入れる、封の後にsignalを見ない、中止を`HOST_ERROR`にする、scannerを検査しない、保護の失敗で拒否しない。

結果は25件中25件を検出した（同値0）。どれも、DBなしの段（`enforcement.list.test`が8件、`plan-kysely.list.test`が17件）で検出した。そのため、実PostgreSQLの段はbaselineでだけ走った。baselineは4段ともpassした。

書き換えた行を探す既存の一覧も、流し直した（§6）。

## 6. 検証

| コマンド | 結果 |
|---|---|
| `pnpm test`（typecheck、`check:generated`、`check:boundaries`、DBなしの全試験） | 654件中654件pass（644件に、`plan-kysely`の4件と`enforcement`の6件を足した） |
| `pnpm run test:postgres`（実PostgreSQL 17.12） | 90件中90件pass（87件に、`list.pg.mjs`の3件を足した） |
| 欠陥注入（`--allow-dirty`、commit前の作業ツリーで実行） | I3-04d 25/25（レビューの修正の後に流し直した）。`list.ts`を書き換える既存の一覧も流し直した: I3-04b 16/16、I3-03c 8/8、I3-03a 12/12（同値1）、I3-02a 19/19（同値1）。どれもbaselineがpassし、終了後に`after`で束ね直した |
| `pnpm run package:check` | exit 0、failuresなし。tarball: `@accesskit/enforcement` 19,044 B、`@accesskit/plan-kysely` 20,541 B。束（gzip）: `enforcement` 9,490 B（`enforceRead`・`enforceWrite`だけの束で、`listPresenterOf`は入らない）、`plan-kysely`（root）11,606 B（変わらない）、`plan-kysely-list` 18,829 B（I3-04bの記録では18,349 B）。consumerで、`listPresenterOf`のbytesが`protectRead`と同じこと、presenterの型を確認 |
| `pnpm audit` | 既知の脆弱性なし |
| `git diff --check` | 問題なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1/`） | 29件中29件OK |
| `pnpm-lock.yaml` | 変更なし |
| 試験の後のcontainer（`org.accesskit.owner`のlabel） | 0件 |

- **benchは実行していない:** `bench/list.mjs`と`bench/shadow.mjs`は、`pg-list.mjs`の`listPage`を通る。既定のpresenter（`PLAIN_PRESENTER`）は値を写すだけで、文の数は変わらない。10万行のbenchは実行していない。

## 7. 依存差分

なし。`@accesskit/plan-kysely`は`@accesskit/enforcement`・`@accesskit/protector-json`・`@accesskit/dlp`に依存しない（presenterは型だけの契約）。`@accesskit/enforcement`のpeerも変わらない。

## 8. 安全上の残余リスク

- **ホストが自分で書くpresenter:** `listPresenterOf`を使わないpresenterが正しく保護するかは、ホストの実装に依る。`listPage`が確かめるのは、答えの形とコードだけである。
- **DLPの間のtransaction:** presenterのDLPの間も、ページのtransactionと接続を持ち続ける。長さは要求の締切（signal）で限るが、接続poolの大きさはホストが決める。
- **列の値と型:** `source.values`は列の値をそのまま渡す。catalogの型と違う値（例: `bigint`の列の文字列、NULL）は、`listPresenterOf`ではその行の拒否（`INVALID_SOURCE`）になり、ページが返らない（閉じる側に倒れる）。ホストの`fieldColumns`は、catalogの型で読める列にする。
- **証跡と計数:** `listPresenterOf`は、行ごとの`DlpRecord`を答えに付けるが、`listPage`はそれを捨てる。`enforceRead`のMetricsPortにあたる計数もない。観測の口はG1-03で作る（DOC-09 M-2(3)）。
- **ページの大きさ（04 §5の出力1 MiB）:** `listPage`も`listPresenterOf`も数えない。G1-03で、層かGatewayが数える（DOC-11の記録 §6）。
- **参照ホストの一覧のDLPの予算:** 参照ホスト（SQLite）は今も行ごとの予算のままで、04 §5から外れている。別のdeltaで揃える。
- **dualのfilter:** `hostReadFields`は行ごとに変わるので、`filter_not_shown`の検査には入らない（ADR-054、既存ホストの責任）。

## 9. 次

- 次のdeltaはG1-02d（DOC-09 §4.7）。参照ホストのチケットのGETをGateway経由にし、`hasDuplicateKeys`を`@accesskit/gateway/json`に置き換える。
