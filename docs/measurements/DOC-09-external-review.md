# DOC-09 | 外部レビューの指摘と、G1-02dの前に置くdelta

- 実施日: 2026-12-17 JST
- ブランチ: `doc/09-review-plan`（main `3d03f27`の上）
- 位置付け: G1-02cまでの開発状況と今後の計画を、別のAIモデル（Antigravity CLI、Gemini 4 Neon XHigh）にレビューしてもらった。指摘のうちH-1〜H-3とM-1は、POの指示（2026-12-17）で、G1-02dの前に片付けるdeltaとして計画に入れる。
- しなかったこと:
  - コード・契約・ADRの決定は変えていない。ADR-059の§8に、deltaの順序だけを足した。
  - レビューの本文は、手元の絶対パスを含むのでコミットしない。要点は、この記録にまとめ直した。

## 1. レビューの条件

- **対象:** main `3d03f27`（PR #75のmerge）。
- **読み方:** 読取りだけ。許したコマンドは、ファイルの一覧・表示・検索と、`git log`・`git show`・`git diff`・`git status`・`git ls-files`だけである。試験・build・ネットワークは使っていない。
  - そのため、試験の件数・欠陥の検出数・性能の数値は、記録に書いた値をそのまま前提にしている。
- **レビューの後の作業ツリー:** 変わっていない（`git status`で確かめた）。

## 2. 要約

| 重要度 | 件数 |
|---|---|
| 重大 | 0 |
| 高 | 3（H-1〜H-3） |
| 中 | 5（M-1〜M-5） |
| 低 | 1（L-1、細目5） |

- **総評:** 越権・テナントの越境・mandatory denyの迂回を許す欠陥は、読んだ範囲では見つからなかった。G1に入ってからは、部品は堅いが、部品どうしの接続とパックの設計との間にずれが出始めている。
- **良い点として挙がったこと:** 純粋なcoreとfail closed、実DB・実HTTPでの検証、コンパイルの失敗を検出と数えない欠陥注入、上流のライブラリの囲い込み、公開リポジトリの衛生。

## 3. 指摘と、コードで確かめたこと

「確かめた」は、このdeltaで該当のコードを読んで確かめたことを指す。試験は書いていない。

### H-1 Gatewayの責務が、05 §1とADR-059 §3より狭い

- **指摘:**
  - routeの登録に、認可・DLPの段がない（05 §1、ADR-059 §3）。
  - 答えに`ETag`を載せられない。参照ホストのGETは`ETag`を返す（ADR-040）。
  - `parseStrictJson`を外に出していない（ADR-059 §5では、参照ホストがG1-02dで使う）。
  - エラーの`code`が、参照ホストとGatewayで違う。
- **確かめたこと:**
  - `GatewayRoute`の項目は、`method`・`path`・`body`・`query`・`handle`だけである。
  - §3の「認可・DLPの段」を後へ送ったことは、ADR-059の「G1-02bで具体化したこと」にも「G1-02cで具体化したこと」にも書いていない。
  - 参照ホストのGETの200は、`ETag`をつけて返す（`examples/reference-host/src/host.mjs`）。Gatewayの答えは`{ status, body }`か`{ status, bytes }`だけで、他のキーは500にする。
  - `parseStrictJson`は、`index.ts`の中でだけ使っている。
- **扱い:** DOC-10（ADR-059の改め案、POの決定）、G1-02e（実装）。

### H-2 Bearerの待ちが要求のsignalで止まらない。締切のtimerが残る

- **指摘:**
  1. `createBearerAuthenticator`は、`verify`にsignalを渡さない。要求の締切を過ぎても、JWKSの取得の締切（既定5秒）まで、同時数の枠を持ち続ける。
  2. Gatewayは、要求ごとに`AbortSignal.timeout`を作る。このtimerは、処理が終わっても発火まで残る。
  3. `@accesskit/identity-jose`の`bodyOf`は、読取りが例外で抜けたとき、readerを手放さない。そのため、`fetchKeySet`の`catch`での`res.body.cancel()`は、lockされたstreamに対して失敗する（失敗は握りつぶされる）。
- **確かめたこと:**
  1. `JwksVerifier.verify(token, now)`はsignalを受けない。`bearer.ts`は、`verify`の後で`signal.aborted`を見るだけである。
  2. `index.ts`は`AbortSignal.any([request.signal, AbortSignal.timeout(limits.deadlineMs)])`を作る。`AbortSignal.timeout`が発火まで残ること（1つ約0.7 KB）は、D2-03bで測り、`scripts/bench-dlp.mjs`の注記に書いた。参照ホストは、終わったら消すtimerを使う。Gatewayでのヒープへの影響は、測っていない。
  3. コードはそのとおりである。例外が起きるのは主にabortのときで、そのときstreamはすでにerrorになっていると見る。したがって影響は小さい（試していない）。
- **扱い:** G1-01d（1と3）、G1-02e（2）。

### H-3 `@accesskit/plan-kysely`の一覧が、保護・DLPを通らない項目を返す

- **指摘:**
  - `listPage`は、行ごとの認可の決定を捨て、項目だけのobjectを返す。ホストは、その行に`protectRead`（ADR-025・026）や出力のDLP（ADR-050）をつなげない。
  - 保護で隠した項目でのfilterを止めない（参照ホストは止める）。
  - `filterKey`を作るとき、filterを並べ替えない。
- **確かめたこと:**
  - `list.ts`は、決定`d`の`fields`から`itemOf(row, shown)`を作り、`d`は返さない。
  - `filterKey`は、渡された順のままの`JSON.stringify`である。
  - 参照ホストは、読取りのprofileがremove・block・maskする項目でのfilterを400（`filter_not_shown`）にする。`listPage`には、この検査がない。
- **扱い:** DOC-11（ADR-055の改め案、POの決定）、I3-04d（実装）。

### M-1 D2以降の性質試験が`AK_SEED`・`AK_RUNS`を使わない

- **指摘:** CIは`AK_SEED`と`AK_RUNS`（PRで2,000、Nightlyで20,000）を設定している。しかし、D2以降に足した性質試験はseedを固定せず、回数も固定である。そのため、欠陥注入の結果が実行ごとに変わり（G1-02bの記録）、Nightlyの探索も新しい境界に届かない。
- **確かめたこと:** `fc.assert`を使う22ファイルのうち、次の12ファイルが`AK_SEED`を読まない。
  - `packages/dlp/test/`の2ファイル、`dlp-detectors`、`dlp-secretlint`、`enforcement/test/dlp.test.mjs`
  - `packages/protector-json/test/`の2ファイル
  - `packages/identity-jose/test/verify.test.mjs`
  - `packages/gateway/test/`の4ファイル
- **扱い:** CI-02。

### M-2〜M-5、L-1（今回の計画には入れない）

| ID | 指摘 | 確かめたこと | 扱い |
|---|---|---|---|
| M-2(1) | Gatewayは、答えの大きさを、コピーと`JSON.parse`の後で見る | 確かめた | G1-02e |
| M-2(2) | `.`・`..`の段の拒否は、`fetch(Request)`ではURLが先に解決されるので働かない | ADR-059「G1-02bで具体化したこと」に、adapterがdot segmentを解決すると書いた。§3の文が実態と合わない | DOC-10（文を直す） |
| M-2(3) | 401・503・413などを、ホストの指標に出す口がない | G1-02cの記録§10に、未実装と書いた | G1-03 |
| M-3 | 検査の盲点。`check-boundaries`が`fetch`の直接の呼出しと公開`.d.ts`の型の依存を見ない。`package:check`がライセンスの許可集合を確かめない。SBOMがE1-04の後は更新されていない。欠陥注入はI3-02a以降のぶんしか再現できず、CIで流していない。型だけのpeerに`peerDependenciesMeta`の`optional`がない | `peerDependenciesMeta`がどの`package.json`にもないことだけを確かめた | 後（§5） |
| M-4 | 直接のruntime依存5つが、すべて保守者1人。Honoはdispatchだけをしている。`kysely`のpeerが完全一致の版 | 確かめていない（保守者の数は、各依存の記録の値） | 後（§5） |
| M-5 | ADR-048がproposedのまま、契約の変更が製品に入っている。「具体化したこと」に実質的な変更が入っている。`README.md`が古い | `README.md`のパッケージの一覧が4つであることだけを確かめた | 後（§5） |
| L-1 | 細部。dlp-secretlintの写しが非ASCIIの文字を空白にする。RSAの鍵長の数え方。BOMの扱いの違い。JSONのエスケープから来る単独サロゲート。ルートの`devDependencies`に`gateway`・`identity-jose`がない。IssueのID`G0-06`の重複 | ルートの`devDependencies`にないことだけを確かめた | 各パッケージを次に触るとき |

## 4. G1-02dの前に置くdelta（POの指示）

上から順に行う。どのdeltaも、前のdeltaの結果（試験・欠陥注入）を使うので、並行にはしない。

| 順 | ID | 内容 | 指摘 | POの決定 |
|---:|---|---|---|---|
| 1 | CI-02 | 性質試験をすべて`AK_SEED`・`AK_RUNS`に従わせる | M-1 | 不要 |
| 2 | G1-01d | Bearerの待ちを、要求のsignalで止める。JWKSの本文の読取りの後始末 | H-2(1)(3) | 不要（互換を保つ追加。PRで確かめてもらう） |
| 3 | DOC-10 | ADR-059の改め案（proposed） | H-1、M-2(2) | 要る |
| 4 | G1-02e | Gatewayの締切のtimer、答えの検査の順、DOC-10の決定の実装 | H-2(2)、M-2(1)、H-1 | DOC-10の決定を使う |
| 5 | DOC-11 | ADR-055の改め案（proposed） | H-3 | 要る |
| 6 | I3-04d | DOC-11の決定を`@accesskit/plan-kysely`に実装する | H-3 | DOC-11の決定を使う |
| 7 | G1-02d | 予定どおり（参照ホストのチケットのGETをGateway経由に） | — | — |

IDの`G1-02e`は`G1-02d`より後の文字だが、G1-02dより先に行う。`G1-02d`の名前は、ADR-059と既存の記録が参照しているので変えない。

### 4.1 CI-02（M-1）

- §3の12ファイルの`fc.assert`に、`AK_SEED`（既定20261203）を渡す。回数は`AK_RUNS`に従わせる。
- 読み方は、既存の`test/property/`に合わせる。重い非同期の試験は、`test/property/lifecycle.property.test.mjs`と同じく、`AK_RUNS`の一部（下限つき）にする。
- 確かめること:
  - 同じseedで2回流して、同じ結果になること。
  - `AK_RUNS`を小さくしても大きくしても、試験の意味が変わらないこと。
- 最初に行う理由: 後のdeltaの欠陥注入を、実行ごとに変わらない結果にするためである。

### 4.2 G1-01d（H-2の1と3）

- `JwksVerifier.verify(token, now, signal?)`: 鍵の取得は、今までどおり要求の間で共有する（同時に1回だけ）。呼び手の待ちだけをsignalと競わせ、abortなら`unavailable`を返す。signalを渡さなければ、今までと同じに動く。
- `createBearerAuthenticator`は、受けたsignalを`verify`に渡す。
- `bodyOf`は、例外で抜けるときもreaderをcancelして手放す（`packages/gateway/src/body.ts`と同じ形）。
- 確かめること:
  - JWKSが遅いとき、要求の締切で503が返り、同時数の枠もすぐ戻ること（実loopback HTTP）。
  - 1つの要求のabortが、同じ取得を待つ他の要求を止めないこと。
  - 欠陥注入。
- 公開APIに省略できる引数を足すので、ADR-058の改めとして書く。

### 4.3 DOC-10（H-1、M-2(2)）

ADR-059の改め案をproposedで書き、POが決める。決めること:

- **(a) 認可・投影・DLPの段の置き場所:**
  - 案1: §3のとおり、routeの登録に段を持たせる。Gatewayは`@accesskit/enforcement`に依存する。
  - 案2: Gatewayは、HTTPと認証の境界に限る。認可・投影・DLP・最終のepochの検査は、その上の層（G1-03）で必ず合成し、段を省けない形をそこで作る。§3の文を改める。
- **(b) 答えの`ETag`:** 閉じた形（引用符つき、文字の範囲と長さの上限）の`etag`を答えに許すか。
- **(c) 重複キーの検査を、参照ホストへどう渡すか:** subpathで出すか、参照ホストが要求の本文をGatewayに任せる形にして出さないか。
- **(d) エラーの`code`:** 参照ホストとGatewayで揃えるか（どちらに揃えるか）。
- **(e) §3のdot segmentの文:** `fetch(Request)`では、正規化はURLの解析とadapterが先に行う。正規化していないpathの拒否は、adapterか前段の要件であることを書く（決定でなく、文の訂正）。

### 4.4 G1-02e（H-2の2、M-2(1)、H-1の実装）

- 締切を、要求が終わったら消すtimerにする（`AbortController`と`setTimeout`・`clearTimeout`）。`check-boundaries`の例外を、それに合わせる。
- 答えの`bytes`の大きさを、コピーと`JSON.parse`の前に見る。
- DOC-10の決定（`ETag`、parserの出し方、エラーの`code`）を実装する。
- 確かめること:
  - 締切の後も、締切前に終わった要求のtimerが残らないこと。
  - 大きすぎる`bytes`を、解釈せずに500にすること。
  - 欠陥注入。

### 4.5 DOC-11（H-3）

ADR-055の改め案をproposedで書き、POが決める。決めること:

- **一覧の行を、保護と出力のDLPへどうつなぐか:**
  - 案1: 行ごとに決定を返す。
  - 案2: 行を変換するホストの関数を必須にする。
- **保護で隠した項目でのfilter:** 拒否するか。参照ホストと同じにするか。
- **`filterKey`:** filterの順に依らない形にするか。

### 4.6 I3-04d（H-3の実装）

- DOC-11の決定を、`@accesskit/plan-kysely`の`./list`に実装する。
- 実PostgreSQLで試験する（`pnpm run test:postgres`）。欠陥注入も行う。

### 4.7 G1-02d（予定どおり、1つ足す）

- 参照ホストのチケットのGETを、Gateway経由に置き換える（ADR-059 §8）。
- 足すこと: 旧`node:http`の入口に、同じ経路が残らないことも試験する（レビューの提案。G05）。

## 5. 後へ回す指摘

- **M-2(3) 観測の口:** G1-03で作る。レビューは、G1-03を2つに分ける案も出した。前半が許可したupstreamの呼出しの部品、後半がGateway・認可・upstreamの結合とG1のゲートである。分けるかどうかは、G1-03の着手のときに決める。
- **M-3 検査の盲点:** 別のdeltaで扱う（CI-03の候補）。SBOMは、G1のゲートで全体を作り直す候補にする。
- **M-4 依存:**
  - Hono 5.xの見直し（14日を満たすのは2026-12-22）のときに、Honoを続けるか外すかも比べる。
  - `kysely`のpeerの範囲は、publishの前に決める。
- **M-5 進め方:**
  - ADR-048を分けるかどうかは、ADR-048のPO決定と一緒に決める。
  - `README.md`の更新は、DOCのdeltaで行う。
  - ADRを起こす基準は、POと相談する。
- **L-1:** 各パッケージを次に触るときに直すか、残余リスクに書く。

### 5.1 POの決定の順（レビューの提案）

| 順 | 対象 | 詰まる時期 |
|---:|---|---|
| 1 | DOC-10（ADR-059の改め、H-1） | G1-02eの前 |
| 2 | ADR-056（とADR-009） | I2-01の前 |
| 3 | ADR-048（実装済みの契約の変更と、本番の監査の扱いを分けるか） | 業務ホストで監査を本番に使う前 |
| 4 | ADR-034（Cedarの比較） | 業務ホストへの導入を説明する前 |
| 5 | ADR-057の決定4 | 当面は詰まらない |

この記録の§4に入れたDOC-11も、I3-04dの前に要る。

## 6. 検証

文書だけの変更である。

| コマンド | 結果 |
|---|---|
| `git diff --check` | 出力なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1/`で） | すべてOK |

## 7. 次

CI-02: 性質試験をすべて`AK_SEED`・`AK_RUNS`に従わせる（§4.1）。
