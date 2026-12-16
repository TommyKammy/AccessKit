# ADR-050 | EnforcementへのDLPの組込み（入力DLP・出力DLP、draftとseal、書込み可能fieldのredact）

- Status: accepted（DOC-06、2026-12-17 PO決定。提案どおり。一覧のページ全体でDLPの予算を共有するかは決めていない（D2-03b §8））。起案: D2-01b、2026-12-06
- Date: 2026-12-06
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 04 §4（処理順序のDとG、ライフサイクル、運用指標）、ADR-008（必須・任意・不要の3経路、格下げなし）、ADR-018、ADR-026（固定mask、sealed response、`mask_writable`）、ADR-028（`decideAndSeal`の前後にDLP）、ADR-029（`guard`の位置）、ADR-030、ADR-049（scanner）、INV-09、INV-10、INV-16、S11、S16、受入L01・L02

## Context

ADR-049は、DLPのscanner（`@accesskit/dlp`）を作り、Enforcementへの組込みを後続に残した。

04 §4の順序は次のとおりである。

- 認可（C）の後に、入力の検査と必須のDLP（D）を行い、それからホストの読取り・guarded command（E）を実行する。
- 投影（F）の後に、出力DLPと変換（G）を行い、それから検査・serialize・最終チェック（H）をする。
- 入力DLPが変えてよいのは、外部へ送る写しだけである。申請内容や業務操作の意味が変わる場合は、拒否するか、再承認を求める。
- commitの後に出力DLPが失敗しても、commitを取り消せたとは扱わない。

これまでの`decideAndSeal`は、判定と`protectRead`（投影・profile・serialize）を、awaitを挟まない1つの同期の手順で行っていた（bytesは判定と同じ行の状態から作られる）。Detectorは非同期なので、そのままでは、その間に入れられない。

ADR-026は、書込みactionが受け付けるfieldへのmaskを、profileの検査で拒否した（`mask_writable`）。利用者がmaskを書き戻すと、元の値を失うからである。DLPのredactにも、同じ問題がある。

## Decision（提案）

### 1. 読取りを2段にする（protector-json）

`protectRead`を、次の2つに分ける。`protectRead`は、この2つを続けて呼ぶだけになる（結果は変わらない）。

- **`draftRead(protection, decision, source)`**
  - 投影とprofile（remove・mask・block）までを行い、値の写しをdraftに入れる。判定と同じ同期の手順で呼ぶ。
  - 結果は、draft（不透明。profileのIDと版だけが見える）と、走査してよい文字列fieldの一覧（`{ field, text, writable }`）。
  - profileがmask・removeしたfield、数値・真偽値は一覧に入らない。
- **`sealDraft(draft, detection?)`**
  - draftの写しにredactを適用し、schemaの検査・byte上限・sealをする。
  - `detection`は、`{ mask, redactions: [{ field, ranges }], detectorVersions, findingCount }`。
  - 次のどれかなら`INVALID_DETECTION`にし、一部だけ適用することはしない。
    - plain dataでない。
    - draftの文字列fieldでない、profileがmaskしたfield、同じfieldが2回。
    - 範囲が空・逆順・範囲外・重なる・並んでいない、surrogate pairを分ける。
    - maskが1〜64文字の整形式でない。
    - versionsが16を超える、1つが257文字（128文字のIDと版と`@`）を超える、countが非負の整数でない。
  - **書込み可能なfield:** redactの範囲が、書込みactionの受け付けるfieldにあれば、応答全体を`blocked`/`REDACT_WRITABLE`にする（ADR-026の`mask_writable`と同じ理由）。
  - 証跡（`ProtectionEvidence`）: `detectorVersions`と`findingCount`はdetectionの値。`outcome`は、profileかDLPが何かを置き換えたら`redact`（ADR-026の拡張）。

draftはsealの時点で、判定と同じ行の写しだけを持つ。走査を待つ間にホストの行が変わっても、bytesには入らない。「bytesは判定と同じ行の状態から作る」という性質は保つ。

### 2. 出力DLP（読取りと、書込みの応答）

- planに`dlp`（読取り）・`respond.dlp`（書込みの応答）として、`output`のprofileのscannerを渡す。
- draftの文字列fieldを、actionのfieldの順に1つずつ走査する。
  - 最初のblockで止め、`dlp_output`の段階で拒否する。理由はscannerのもの（`DETECTOR_FAILED`・`BLOCK_FINDING`・`UNKNOWN_CLASSIFICATION`・`TEXT_TOO_LARGE`など）。
  - redactは、その範囲をscannerの結果（`ranges`）から受け取り、`sealDraft`に渡す。`sealDraft`は、自分の写しに対して範囲を検査し直す。
- 書込みの応答のDLPの失敗は、応答を出さないだけで、commitは`committed`のまま（04 §4）。

### 3. 入力DLP（書込み）

- planに`inputDlp`として、`input`のprofileのscannerを渡す。
- `validateWrite`の後、commitの前に、検査済みのchangesの文字列の値を1つずつ走査する（段階`dlp_input`）。
- blockは拒否する。**redactも拒否する**（`REDACT_IN_INPUT`）。commitには、検査済みのchangesを変えずに渡すか、何も渡さない。04 §4の「意味が変わる場合は拒否」による。
- 拒否したら、commitは呼ばない。

### 4. scannerの受け取り方と締切

- **方向:** scannerは、そのprofileの方向（`output`・`input`）で確かめる。違えば、またはscannerでなければ、最初の段階で`HOST_ERROR`にし、何も呼ばない。
  - 書込みの応答のscannerは、これまでどおり`respond`を読むcommitの後で確かめ、違えば応答を出さない（`load`/`HOST_ERROR`、commitは`committed`）。
- **締切:** DLPを持つplanには、`signal`が必要である（なければ`HOST_ERROR`）。Enforcementもscannerもtimerを持たない（ADR-029、ADR-049）。
  - 各走査はsignalと競わせる（`guard`）。中断は、その段階の`ABORTED`・`DEADLINE_EXCEEDED`。中断の後に届いた結果は捨てる。
- **scannerの結果の検査:** 状態・証跡の形が違えば、その段階の`HOST_ERROR`にする。scannerはホストが渡すobjectなので、`@accesskit/dlp`以外の物でも、Enforcementは結果を信じない。
- **3つの経路（ADR-008）:**
  - **不要:** scannerがなければ、これまでと同じ（Detectorの停止の影響を受けない）。
  - **任意・必須:** Detectorごとの`required`はscannerのcompileしたprofileが持ち、Enforcementは変えない。

### 5. 上限はリクエストごと（04 §5）

- 1回の実行（読取りとそのstaleの再試行、書込みの入力とその応答）の走査すべてで、本文の合計はUTF-8で64 KiB以下、findingsの合計は512以下とする。各走査は、scannerの上限（1回の走査で64 KiB・512）も守る。
- **本文:** 走査の前に、残りの予算と比べる（上限で数えるのをやめる）。超える値はDetectorに渡さず、`TEXT_TOO_LARGE`で拒否する。
- **findings:** 走査の後に合計を数え、512を超えたら`TOO_MANY_FINDINGS`で拒否する（一部だけ使わない）。
- 予算は再試行と応答でも共有する。上限に近い読取りは、staleの再試行の後に`TEXT_TOO_LARGE`になりうる。また、書込みの入力が予算を使い切ると、応答を出さない（commitは`committed`のまま）。

### 6. 証跡と指標

- **証跡:** 読取りの`evidence.dlp`、書込みの`evidence.dlp`（入力）・`evidence.response.dlp`（応答）。
  - 含めるもの: 方向、profileのIDと版、結果（allow・redact・blocked）と理由、走査した値の数、findingsの数、置換した範囲の数、使ったDetectorの版、飛ばした任意Detector。
  - 含めないもの: 本文、field名、範囲、分類。
- **指標:**
  - `enforcement_result`の`stage`に`dlp_input`・`dlp_output`が加わる。
  - Detectorの`dlp_result`とDLPの`protection_blocked`は、scannerの指標portが送る（ホストはcreateScannerに同じportを渡す）。Enforcementは二重に数えない。

## Alternatives

- **sealした応答のJSONの文字列を走査する:** offsetがJSONのescapeとずれ、置換でJSONを壊しうる。fieldごとに、draftの値を走査する。
- **protector-jsonがDLPを呼ぶ:** protector-jsonが非同期になり、dlpへの依存ができる。draftとsealに分け、走査はEnforcementが行う。
- **scannerが返す置換後の本文をそのままsealに入れる:** sealDraftが任意の文字列を受け取ることになる。範囲とmaskだけを受け取り、draftの写しに自分で適用する（行の値とmask以外は入らない）。
- **入力のredactを適用してcommitする:** 業務操作の内容が変わる（04 §4）。拒否する。
- **書込み可能なfieldのredactを許す:** 利用者が置換後の本文を書き戻すと、元の値を失う。応答全体をblockにする（ADR-026と同じ）。このfieldにredactの分類を出したいホストは、そのfieldをprofileでremoveするか、読取りのactionから外す。
- **scannerをcompileしたprotection profileに束縛する:** 読取りのplanから`dlp`を外せないようにできる。一方で、protector-jsonがdlpの型を知ることになる。今は、`protection`と同じplanの設定（ホストの信頼された設定）とした。採否はPO。

## Security invariants

- INV-16・L01: 必須Detectorの失敗（error・timeout・unsupported・invalid、締切）は、読取り・応答・入力のどれでも拒否になる。任意の失敗は`skipped`として証跡に残る。
- L02: blockと未知の分類は、応答（または書込み）全体を拒否する。redactは、検査した範囲だけを固定のmaskで置き換える。拒否した結果は本文を持たない。
- INV-09・INV-10: sealする値は、判定と同じ同期の手順で作ったdraftの写しと、maskだけである。
- S11: 範囲の誤りは`INVALID_DETECTION`（拒否）。scannerの結果の形の誤りは`HOST_ERROR`（拒否）。
- S16: 証跡と指標に、本文・field名・範囲・分類を含めない。

## Compatibility

- **protector-json:** `draftRead`・`sealDraft`・`MAX_DETECTOR_VERSIONS`と型を加える。`PROTECTION_ERROR_CODES`に`INVALID_DRAFT`・`INVALID_DETECTION`・`REDACT_WRITABLE`を加える（contracts/11 §3の`reasonCode`は`string`なので、契約の型には代入できる）。`protectRead`の結果は変わらない。
- **dlp:** `DlpScanner`に`profile`、redactの結果に`ranges`（併合した範囲、証跡には入らない）を加える。
- **enforcement:**
  - planに`dlp`・`inputDlp`・`respond.dlp`（いずれも任意）を加え、段階に`dlp_input`・`dlp_output`、理由に`REDACT_IN_INPUT`とscannerの理由を加える。
  - `@accesskit/dlp`をpeer（型だけ）にする。
  - DLPのないplanの結果と証跡は変わらない。
- **参照ホスト:** 変えていない（DLPのないplan）。

## Verification evidence

D2-01b（[記録](../measurements/D2-01b-enforcement-dlp.md)）。

D2-03c（[記録](../measurements/D2-03c-dlp-stop-gate.md)）: 停止したDetectorで、入力DLP（必須）は更新を503にしてcommitせず、出力DLPは任意のprofileでだけ配送を続けることを、参照ホストのrouteで確かめた。

## Rollback

planの`dlp`・`inputDlp`・`respond.dlp`を除く。protector-jsonの`protectRead`は、draftとsealの合成のまま残せる。
