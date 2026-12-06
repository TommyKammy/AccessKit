# D2-02c | 参照ホストへのDLPの組込み

- 実施日: 2026-12-06 JST
- ブランチ: `d2/02c-host-dlp`（main `058de73`の上）
- 位置付け: D2-02を3つのdeltaに分けた3つ目（D2-02a: メール・電話、D2-02b: Secretlint）。D2-01bの記録の引継ぎ#1（参照ホストへの組込み）を閉じる
- 受入: L01・L02・L03を、参照ホストのroute（GET、一覧、PATCH、受領証）で、実loopback HTTPと実SQLiteで確かめる。D2-03のGateでL01〜L05を経路ごとに確かめる前提
- 関係: ADR-008、ADR-018、ADR-049、ADR-050、ADR-051、ADR-052、ADR-053（新規）、04 §4、04 §6、INV-16
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/src/dlp.mjs`（新規） | 定型Detector（メール、電話、Secretlint）、DLP profileのファイルの読込みとcompile、型のscanner（`dlpScanners({ output, input, metrics, detectors })`。方向を確かめる） |
| `examples/reference-host/config/ticket-output.dlp.json`・`ticket-input.dlp.json`（新規） | Ticketのprofile（ADR-053 §3） |
| `examples/reference-host/src/resources.mjs` | 記述子の任意の`dlp`（方向を作成時に検査）。`ticketResource({ dlp })` |
| `examples/reference-host/src/host.mjs` | `createHost({ dlp })`。読取りの計画に`dlp`、更新の計画に`inputDlp`と`respond.dlp`。DLPの段階の応答（ADR-053 §4） |
| `examples/reference-host/test/dlp.test.mjs`（新規、14件） | 下記§3 |
| `examples/reference-host/package.json`・lockfile | `@accesskit/dlp`・`dlp-detectors`・`dlp-secretlint`（workspace）。lockfileは9行（workspaceのlinkだけ） |
| ADR | ADR-053（proposed）を追加。READMEを更新 |

製品パッケージ（`packages/`）は変えていない。ProjectのGET（I1-08b）は、DLPを持たない。

## 2. 設計の要点（ADR-053）

- **型の記述子に`dlp`:**
  - `output`は型のすべての読取りに走る（単一のGET、一覧の各行、受領証のitem、更新の応答のitem。どれも`readItem`かenforceWriteの`respond`を通る）。
  - `input`は更新の検査済みの値に走る。
- **Ticketのprofile:**
  - 入力は、連絡先と秘密をすべてblockにする。
  - 出力は、連絡先をredact、秘密をblockにする。
  - 連絡先を書込み可能なfield（`title`、`status`）に入れさせないので、出力のredactが効くのは`internalNote`だけになる。既に`title`に電話番号を持つ行（移行前のデータを想定）は、agentの読取りが`REDACT_WRITABLE`で404になる（試験で確かめた）。
- **応答:**

  | 状況 | 応答 |
  |---|---|
  | 内容による拒否（読取り） | 404 |
  | 内容による拒否（入力） | 400 `bad_request` |
  | 必須のDetectorの失敗、DLPの段階の締切 | 503 |
  | 一覧に出さない行がある | ページ全体を503 |
  | 応答のitemが拒否された | itemを出さない（commitは残る） |

- **DLPの応答の前の確認（PR #36のレビュー）:** DLPの段階はAccessKitのallowの後に走り、enforcementはDLPの拒否で、最終確認やトランザクションを経ずに返る。そのため、404以外のDLPの応答（503、400）は、判定が今も成り立つことを最終確認と同じ形で確かめたときだけ返す。まず行を読み、その後awaitを挟まずに、(1) 利用者をセッションのキャッシュではなくディレクトリから今の状態で読み、有効・所属が有効・判定の時のepoch・判定の時のpolicyであること、(2) 行が判定の時の版であること（制限付きになるなど行が変わると版が進む）、(3) 型がホストの認可（`hostAuthorization`）を持つときは、ホストがその行への操作を許すこと、を確かめる。行の取得はリクエストのsignalで締切に縛り、締切までに答えない・失敗した取得では確かめられない。同期のstore（参照ホストのSQLite）は締切の後でもすぐ答えるので、DLPの締切は503のまま。確かめられないときは、存在しない行と同じ404を返す（存在の手がかりにしない）。ログには拒否の原因（`DETECTOR_FAILED`など）を残す。
- **指標:** scannerはホストの`MetricsPort`を共有し、Detectorごとの`dlp_result`を`profileId`つきで数える。

## 3. 受入

`examples/reference-host/test/dlp.test.mjs`（14件）。実loopback HTTP、実SQLiteのファイル、合成のprincipal・ticket・連絡先・秘密を使う（秘密は実行時に断片をつないで作る）。

| 試験 | 確かめること |
|---|---|
| profile | 出力は連絡先redact・秘密block、入力は3つともblock。Detectorはすべて必須で、版は登録するDetectorと一致。方向の違うscannerは、ホストの作成時と`dlpScanners`で失敗する |
| GET | 秘密のない本文はそのまま、DLPの記録は`allow`。`internalNote`の電話とメールは`[REDACTED]`（本文に`5678`も残らない）。ログに本文がない。指標の`dlp_result`は3つのDetector、`profileId: ticket-output`。所有者（employee）の読取りは`internalNote`を持たない |
| GET（拒否） | `internalNote`の秘密は404（`dlp_output`・`BLOCK_FINDING`、ログに秘密がない）。`title`の電話番号は404（`REDACT_WRITABLE`） |
| 一覧 | `?status=open`の行は単一のGETと同じに置き換わる。秘密を持つ行を含む`?status=closed`は503（`items`なし） |
| PATCH（入力） | `title`の電話・メール・秘密・全角の電話は400（`dlp_input`・`BLOCK_FINDING`）で、行は変わらない。ログに入力がない |
| PATCH（応答） | 秘密のない更新はcommitし、応答のitemの`internalNote`は置き換わる（保存された行は変わらない）。同じoperationの再送は、受領証から答える。commitした行が秘密を持てば、itemを出さずに受領証を返す（commitは残る） |
| Detectorの失敗 | 電話のDetectorが`error`を返すと、GETは503（`DETECTOR_FAILED`）、PATCHは503で何もcommitしない |
| 締切 | signalの中断まで答えないDetectorでは、締切（300 ms）で503（`dlp_output`） |
| ホストの認可との合成 | ホストが拒む行では、必須のDetectorの失敗（GET、PATCH）と入力の拒否（PATCH）が、存在しない行と同じ404になる（本文も同じ）。ホストが許す行は503・400のまま。どちらも何もcommitしない。確認の行の取得が答えないとき、締切（300 ms）で404になる |
| 今の利用者（ホストの認可のない型） | Detectorの実行中に利用者が無効になる・所属を失う・ロールが変わると、Detectorの失敗（GET、PATCH）と入力の拒否（PATCH）が404になる。変わらなければ503・400のまま。何もcommitしない |
| 行の変更 | Detectorの実行中に行が制限付き（`restricted`）になると（行の版が進む）、Detectorの失敗（GET、PATCH）と入力の拒否（PATCH）が404になる |
| 行の取得の後の確認 | ホストの認可を持つ型で、確認のための行の取得の間に利用者がagentでなくなると、GETもPATCHも404になる |
| ホストの認可と今の利用者 | Detectorの実行中に利用者がagentでなくなると（ホストはagentだけを許す）、GETもPATCHも404になる（セッションのキャッシュはagentのまま）。何もcommitしない |
| DLPなし | `dlp`を渡さないホストは、連絡先をそのまま返し、DLPの記録を持たない（「不要」の経路） |

この9件は3回続けて実行し、3回ともpassした（1回約0.6秒）。PR #36のレビューで加えた5件を含む14件も、passした。

## 4. 欠陥注入

`examples/reference-host`の`src`・`config`を1か所ずつ変え、`examples/reference-host/test/`の全体を実行し、元に戻した。14件とも失敗で検出した。PR #36のレビューの修正では、H15〜H21を加えて検出した（新しい試験だけを実行）。

| mutant | 失敗した試験の数 |
|---|---|
| H1 読取りに出力のDLPを渡さない | 5 |
| H2 更新に入力のDLPを渡さない | 2 |
| H3 応答のitemに出力のDLPを渡さない | 2 |
| H4 読取りのDLPの失敗を404にする | 2 |
| H5 拒否した入力を404にする | 1 |
| H6 入力のDLPの失敗を400にする | 1 |
| H7 作成時に方向を確かめない | 1 |
| H8 入力で電話を許す | 2 |
| H9 出力で秘密をredactにする | 4 |
| H10 電話のDetectorを任意にする | 2 |
| H11 scannerに指標portを渡さない | 1 |
| H12 既定の型が`dlp`を無視する | 7 |
| H13 `dlpScanners`が方向を確かめない | 1 |
| H14 Secretlintを登録しない | 10 |
| H15 GETのDLPの503の前にホストの認可を確かめない | 1 |
| H16 PATCHのDLPの応答の前にホストの認可を確かめない | 1 |
| H17 ホストの認可の確認の取得を締切に縛らない | 1（試験の時間切れ） |
| H18 ホストの認可の確認にセッションのキャッシュの利用者を使う | 1 |
| H19 ホストの認可のない型で、利用者の今の状態を確かめない | 1 |
| H20 DLPの応答の前に、行の版を確かめない | 1 |
| H21 利用者の状態を、行の取得の前に読む | 1 |

## 5. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `node --test examples/reference-host/test/dlp.test.mjs` | 9件中9件pass（3回）。レビューの修正の後、14件中14件pass |
| `node --test "examples/reference-host/test/**/*.test.mjs"` | 162件中162件pass（既存の148件は変えずにpass） |
| `pnpm test`（typecheck、check:generated、check:boundaries） | 493件中493件pass、fail 0 |
| `pnpm run package:check` | ok（製品パッケージは変えていない） |
| `pnpm run bench` | `bench: ok` |
| `pnpm audit` | No known vulnerabilities found |
| `docs/plan/v0.1`で`shasum -a 256 -c MANIFEST.sha256` | ok |

## 6. 依存差分

外部依存の追加なし。参照ホストの依存に、workspaceの`@accesskit/dlp`・`@accesskit/dlp-detectors`・`@accesskit/dlp-secretlint`を加えた（lockfileはlinkの9行）。

## 7. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | precision/recall（L05）、1/16/64 KiBでのDetectorごとのp50/p95/p99、既定の締切（Detectorごと2秒、全体5秒）、L04（listenerの解放）。一覧（最大100行 × 文字列field × 3つのDetector）での走査の費用の計測 | D2-03 |
| 2 | ProjectなどTicket以外の型のDLP profile | 必要になったとき |
| 3 | ADR-053の採否（profileの選び方、応答の対応） | PO |
| 4 | DLPで拒否した結果の確認を、enforcementに移す。今は参照ホストの`disclosableNow`が、DLPの拒否の後に最終確認と同じ確認（行の版、利用者の今の状態とepoch・policy、ホストの認可）を作り直している（PR #36のレビュー）。enforcementが、DLPの拒否でも最終確認を走らせ、その結果を返すようにする。製品パッケージ（`packages/enforcement`）の契約の変更になる | 別Issue（POの決定、2026-12-06。IDは未定） |

## 8. 安全上の残余リスク

- **一覧の拒否:** 秘密を持つ行が1つあると、その行を含むページは毎回503になる（部分的なページは出さない）。運用では、秘密を行から除くか、出力のprofileを見直す。
- **移行前のデータ:** 書込み可能なfieldに連絡先を持つ行は、agentの読取りが404になり続ける（`REDACT_WRITABLE`）。
- **走査の費用:** 一覧の各行、各文字列fieldに、3つのDetectorが走る。行ごとのDLPの予算は64 KiB（ADR-050）で、一覧のページ全体では共有しない。費用は未計測（§7 #1）。
- **締切の中の計算:** Secretlintの実行中の計算は止められない（ADR-052）。
- **Detectorの版の固定:** profileのファイルとDetectorの版が一致しないと、scannerの作成（起動時）に失敗する（ADR-049。試験で一致を確かめる）。ライブラリを上げるときは、profileも更新する。
- **ADR-053はproposed。**
