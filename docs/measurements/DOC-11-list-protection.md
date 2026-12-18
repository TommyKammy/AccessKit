# DOC-11 | ADR-055の改め案（一覧の行と保護・出力のDLP、隠した項目でのfilter、`filterKey`）

- 実施日: 2026-12-18 JST
- ブランチ: `doc/11-list-protection`（main `2426bdf`の上）
- 位置付け: 外部レビューの指摘H-3（[DOC-09](DOC-09-external-review.md) §3・§4.5）。G1-02dの前に置くdeltaの5つ目で、POの決定が要る。
- 成果: [ADR-055](../adr/ADR-055-promoting-postgresql-references.md)の「改め案（DOC-11、2026-12-18 PO決定）」。POは(a)〜(e)をすべて提案どおりに決めた（§4）。ADR-055の§3のP2とCompatibilityの文を、決定に合わせて改めた。
- しなかったこと: コード・契約は変えていない（実装はI3-04d）。ADR-055のPO決定1〜4は変えていない。
- 環境: Node v26.13.0 / darwin-arm64

## 1. 問題（H-3）

- `@accesskit/plan-kysely`の`listPage`は、行ごとの認可の決定を捨て、項目だけのobjectを返す。そのため、ホストはその行に`protectRead`（ADR-025・026）や出力のDLP（ADR-050）をつなげない。
- 保護で隠した項目でのfilterを止めない（参照ホストは止める）。
- `filterKey`を作るとき、filterを並べ替えない。

## 2. 調べたこと（コードを読んで確かめた）

### 2.1 `listPage`（`packages/plan-kysely/src/list.ts`）

- 行ごとに`decide`（`authorize`）を呼び、`allow`でなければページを拒否する（`row_refused`）。
- `allow`なら、`itemOf(row, shown)`で項目を作る。`shown`は決定の`fields`で、dualのときは`hostReadFields`と重ねる。項目は、`fieldColumns`で対応する列の値をそのまま入れたobjectである。決定は返さない。
- その後に、判定の後の確認（`rowsChanged`、次に`epochConfirmed`）をする。
- filterは`ListResource.filters`にある名前と、スカラー値だけを受ける。同じ名前を2度渡しても拒否しない。`filterKey`は`JSON.stringify(filters.map((f) => [f.name, f.value]))`で、渡された順のままである（dualのときは`+host`を足す）。
- 保護の出力schemaとの照合はない。planの`disclosedFields`の検査（`filter_not_disclosed`）は`pageOf`がする。

### 2.2 `listPage`を使うところ

`grep -rln listPage`（`node_modules`・`dist`を除く）の結果は、`packages/plan-kysely`の`src/list.ts`・試験・bench、`test/consumer`、`scripts/package-check.mjs`だけである。製品のホストはまだ使っていない（参照ホストはSQLiteで、`listPage`を使わない）。

### 2.3 参照ホストの一覧（`examples/reference-host/src/host.mjs`の`listItems`）

- 行ごとに`readItem`を呼ぶ。`readItem`は`enforceRead`を1回呼ぶ。この1回で、読込み・認可・投影（read profile）・出力のDLP（`resource.dlp?.output`）・最終の検査を行う。
- 項目は`ProtectedResponse`のbytes（`copyBytes()`）である。ページの大きさは1 MiB（04 §5）で限る（`page_too_large`）。
- その後に、行を読み直し、versionとfilterを確かめ、policyとepochを確かめる。
- filterは、`protectedSchemaOf(protection)`にその項目があり、`const`でないときだけ受ける。違えば400（`filter_not_shown`）。
- `parseListQuery`は、同じ名前の2度目を拒否し、filterを名前で並べ替える。`filterKey`は、並べ替えた後の配列から作る。

### 2.4 単一の読取りの順（`packages/enforcement/src/read.ts`）

- 順は、読込み → 認可と下書き（`draftRead`）→ 出力のDLP（`sealWithDlp`）→ `sealDraft` → 最終の検査である。
- DLPの予算（`newBudget()`）は、`enforceRead`の呼出しごとに1つ作る。
- そのため、参照ホストの一覧は、行ごとに新しい予算でDLPを行う。04 §5は、DLPのtextの合計を「64 KiB UTF-8/request」とする。100行のページなら、1つの要求の上限の最大100倍まで送りうる（試していない。コードから読んだ）。
- `sealWithDlp`は`@accesskit/enforcement`の外に出していない。ホストが`listPage`の行にDLPをかけるには、今は`draftRead`・`sealDraft`（`@accesskit/protector-json`）と自分のDLPの呼出しで組むしかない。

### 2.5 投影の性質（`packages/protector-json/src/project.ts`）

- `projectRead`は、決定がその行（type・id・tenant・version）のallowであることを確かめる。
- 許された項目のうち、`source`にない項目は出さない。そのため、`listPage`が`source.values`を決定の`fields`と`hostReadFields`の重なりに限れば、保護の後もdualのfieldの重なりは保たれる。

## 3. 案の組み立て

- **(a)の案1（決定を返す）では閉じない:** 値の入った`source`を返すので、保護を呼ばずに値を出せる。また、保護・DLPが判定の後の確認の後になり、単一の読取りと順が逆になる。
- **(a)の案3（`listPage`が直接呼ぶ）は置き場所を崩す:** ADR-055 §2は、peerがKyselyと`@accesskit/core`で同じことを、置き場所の理由にした。
- **そこで(a)は案2を提案した:** presenterを必須にし、判定の直後・確認の前に呼ぶ。`items`には`present`の返したものだけが入る。順は`enforceRead`と同じになる。文の数は変わらない。
- **(b)〜(e)は、案2に付く細部と、参照ホストとの違い:** (b)は`sealWithDlp`をホストに写させないため、(c)と(e)は参照ホストと同じ規則にするため、(d)は04 §5の「/request」に合わせるため。

## 4. POの決定

ADR-055「改め案」の各項に、案とトレードオフを書いた。2026-12-18、POは(a)〜(e)をすべて提案どおりに決めた（ADR-055「POに決めてほしいこと」5〜9）。

| 項 | 提案（採用） | 他の案 | 実装 |
|---|---|---|---|
| (a) 行と保護・DLP | 案2: presenter（`shownFields`・`present`）を必須にし、判定の直後・確認の前に呼ぶ。`items`は`present`の結果だけ | 案1: 行ごとに決定を返す。案3: `listPage`が保護とDLPを直接呼ぶ | I3-04d |
| (b) presenterの部品 | 案1: `@accesskit/enforcement`が作る関数を出す（`enforceRead`の手順3〜3aと同じ） | 案2: ホストが組む | I3-04d |
| (c) 隠した項目でのfilter | 案1: `listPage`が`shownFields`と照らし、`filter_not_shown`で拒否 | 案2: ホストの責任 | I3-04d |
| (d) DLPの予算 | 案1: 1ページで1つ | 案2: 行ごと（今の参照ホスト） | I3-04d（参照ホストは別のdelta） |
| (e) `filterKey` | 案1: 同じ名前の2度目を拒否し、名前で並べ替える | 案2: 今のまま | I3-04d |

## 5. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `grep -rln listPage`（§2.2） | §2.2のとおり |
| `git diff --check` | 問題なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | 29件OK |

コードは変えていないので、`pnpm test`と欠陥注入は実行していない。

## 6. 安全上の残余リスク

- **I3-04dまで、`listPage`の項目は保護されない:** 製品のホストはまだ`listPage`を使っていない（§2.2）。I3-04dの前に、`listPage`を業務ホストの一覧に使わない。
- **presenter（(a)の案2）:**
  - DLPの間も、transactionと接続を持ち続ける。長さは要求の締切で限るが、接続poolの大きさはホストが決める。
  - presenterが正しく保護するかは、presenterの実装に依る。(b)の部品を使わずにホストが自分で作ったpresenterは、AccessKitの試験の外にある。
- **ページの大きさ（04 §5の出力1 MiB）:** `listPage`は数えない。今は参照ホストが数える。製品の経路では、G1-03の層かGatewayが数えることになる（Gatewayの`maxResponseBytes`は500、参照ホストは503で、答えが違う）。G1-03で決める。
- **dualのときのfilter:** `hostReadFields`は行ごとに変わるので、(c)の検査（行に依らない）には入らない。既存ホストが行ごとに隠す項目でのfilterは、既存ホストの責任のままである（ADR-054）。
- **参照ホストの一覧のDLPの予算（§2.4）:** (d)は案1に決まったが、参照ホストの一覧は行ごとの予算のままで、04 §5から外れている。別のdeltaで揃える。

## 7. 次

- POは(a)〜(e)を提案どおりに決めた（2026-12-18）。決定は、ADR-055の「POに決めてほしいこと」5〜9、Status、§3のP2、Compatibilityに書いた。
- 次のdeltaはI3-04d（DOC-09 §4.6）。DOC-11の決定を`@accesskit/plan-kysely/list`に実装し、実PostgreSQLで試験し、欠陥注入を行う。
