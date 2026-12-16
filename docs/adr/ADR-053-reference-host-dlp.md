# ADR-053 | 参照ホストへのDLPの組込み（Ticketのprofile、応答の対応、指標portの共有）

- Status: accepted（DOC-06、2026-12-17 PO決定。提案どおり）。起案: D2-02c、2026-12-06
- Date: 2026-12-06
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 04 §4（DとG、運用指標）、04 §6（締切）、ADR-008（必須・任意・不要の3経路）、ADR-018、ADR-045、ADR-046、ADR-049、ADR-050（draftとseal、`REDACT_WRITABLE`、`REDACT_IN_INPUT`）、ADR-051、ADR-052、INV-16、受入L01・L02・L03

## Context

ADR-050で、EnforcementにDLPを組み込んだ。

- 読取りの計画は`dlp`（出力のscanner）を持てる。
- 書込みの計画は`inputDlp`と`respond.dlp`を持てる。

ADR-051・052で、定型Detector（メール、国内電話、Secretlint）ができた。

参照ホスト（`examples/reference-host`）の計画は、まだDLPを持たない。つまり、どのrouteも「不要」の経路である（D2-01bの記録の引継ぎ#1）。

Ticketの型（fixtureのpolicy）では、次のとおりである。

- agentとadminは`internalNote`を読める。
- `update`で書けるfieldは`title`と`status`。

ADR-050の規則により、書込み可能なfieldにredactが出ると、読取り全体を出さない（`REDACT_WRITABLE`）。

## Decision（提案）

### 1. 型の記述子に`dlp`

- resourceの記述子（`resources.mjs`）は、任意で`dlp: { output?, input? }`（`@accesskit/dlp`のscanner）を持てる。
- 方向の違うscannerを持つ記述子は、ホストの作成時に失敗する（リクエストごとには失敗させない。enforcementも実行ごとに確かめる）。
- `createHost({ dlp })`は、既定のTicketの型に渡す。`resources`を渡す場合は、各記述子が持つ。
- scannerは型ごと（tenantごとではない）。DLPのprofileは、tenantのpolicyに依存しない。

### 2. どこで走るか

- **`output`:** 型のすべての読取りで、読取りのprofileの後の各文字列fieldに走る（`dlp_output`）。
  - 対象: 単一のGET、一覧の各行、受領証のitem、更新の応答のitem。
  - blockは本文を出さない。redactはsealに入る。
- **`input`:** 更新の検査済みの値に、commitの前に走る（`dlp_input`）。blockは更新を拒否し、何もcommitしない。

### 3. Ticketのprofile（`config/ticket-*.dlp.json`）

すべてのDetectorは必須。版は、各Detectorの版を固定する。

| profile | `contact.email` | `contact.phone` | `secret.credential` |
|---|---|---|---|
| `ticket-input`（input） | block | block | block |
| `ticket-output`（output） | redact | redact | block |

- 入力でredactは使えない（ADR-050）。連絡先を書込み可能なfieldに入れさせないことで、そのfieldの読取りが`REDACT_WRITABLE`で止まらないようにする。
- 出力のredactが効くのは、書込みできないfield（`internalNote`）である。既に書込み可能なfieldに連絡先を持つ行は、agentの読取りが404になる（記録§2）。

### 4. 応答

| 状況 | 読取り（GET、受領証のitem） | 更新 |
|---|---|---|
| 内容によるDLPの拒否（`BLOCK_FINDING`、`UNKNOWN_CLASSIFICATION`、`REDACT_WRITABLE`、`TEXT_TOO_LARGE`、`TOO_MANY_FINDINGS`、`INVALID_TEXT`） | 404（他の拒否と同じ） | 入力: 400 `bad_request`。応答のitem: 出さない（commitは残り、受領証を返す） |
| 必須のDetectorの失敗（`DETECTOR_FAILED`）、DLPの段階での締切・中断 | 503 | 503（何もcommitしない） |

- 404以外のDLPの応答（503、400）は、判定が今も成り立つことを最終確認（03 §2）と同じ形で確かめたときだけ返す（PR #36のレビュー）。DLPの段階はAccessKitのallowの後、最終確認・トランザクションより前に走り、enforcementはDLPの拒否でそのまま返るので、確かめないと存在の手がかりになる。行を読んだ後、awaitを挟まずに、利用者のディレクトリでの今の状態（有効・所属が有効・判定の時のepochとpolicy）、行の版（判定の時の版）、型がホストの認可（`hostAuthorization`）を持つときはホストの許可（読取りは`read`、更新は型の書込みaction）を確かめる。行の取得はリクエストの締切に縛る。確かめられないときは404。
- 一覧は、これまでどおり、出さない行が1つでもあればページ全体を拒否する（503）。
- 503にするのは、この段階に来た利用者は既に読取り・書込みを許されていて、再試行で成功しうるからである。存在の有無は漏れない。
- ログと指標には、実行のDLPの記録を残す（結果と理由のコード。本文・field・範囲は残さない）。

### 5. 指標portの共有

- scannerは、ホストの`MetricsPort`（contracts/11 §3の名前）で数える。enforcementの実行と同じportである。
- `dlp_result`はDetectorごと（`detectorId`、`outcome`、`profileId`）、`protection_blocked`は理由のコードで数える。

## Alternatives

- **tenantごとのscanner（`protections`と同じMap）:** 今はprofileがpolicyに依存しないので、要らない。必要になれば、記述子の`dlp`を`get(tenantId)`にする。
- **DLPの拒否を403・422で返す:** 読取りの拒否を他と区別すると、内容の性質（秘密や連絡先を含むこと）を示す。読取りは404のまま。入力は、利用者が自分で書いた内容なので、400で示す。
- **出力も連絡先をblockにする:** `internalNote`の電話番号1つで、読取り全体が出なくなる。redactにした。
- **書込み可能なfieldのredactを許す:** ADR-050で採らなかった（書き戻しで元の値を失う）。
- **一覧で、出さない行だけを除く:** 03 §5・I1-02の「部分的なページを出さない」に反する。ページ全体を拒否する。

## Security invariants

- INV-16・L01: 必須のDetectorの失敗は、読取りでも更新でも拒否（503）。更新は何もcommitしない。
- L02: blockは本文全体を出さない（読取り404、一覧503、応答のitemなし）。redactは、検査した範囲だけをmaskで置き換える。
- L03: DetectorのoffsetはUTF-16で、範囲を検査する（ADR-051・052）。保存された行は、DLPで変わらない。
- 04 §4: 入力のDLPは、commitに変えた入力を渡さない（blockは拒否）。
- S16: ログ・指標に、本文・field名・範囲を含めない。

## Compatibility

- DLPのないホスト（`dlp`を渡さない）の結果とログは変わらない（試験で確かめた）。既存の試験148件は、変えずにpassした。
- 参照ホストの依存に、`@accesskit/dlp`・`dlp-detectors`・`dlp-secretlint`（workspace）を加えた。製品パッケージは変えていない。
- ProjectのGET（I1-08b）は、DLPを持たない（記述子に`dlp`がない）。

## Verification evidence

D2-02c（[記録](../measurements/D2-02c-reference-host-dlp.md)）。

D2-03c（[記録](../measurements/D2-03c-dlp-stop-gate.md)）: Detectorの停止は503（`unavailable`）で答え、DLPのない型（Project）のrouteとDLPの前に終わる要求は、停止の影響を受けないことを確かめた（型ごとのDLPを取り違える欠陥を検出）。

## Rollback

`createHost`に`dlp`を渡さない（記述子から`dlp`を除く）。
