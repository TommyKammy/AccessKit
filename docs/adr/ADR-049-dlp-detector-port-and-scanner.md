# ADR-049 | DLPのDetector portと結果の統合（`@accesskit/dlp`、必須検査の状態、effectの優先順位）

- Status: accepted（DOC-06、2026-12-17 PO決定。提案どおり）。起案: D2-01、2026-12-06
- Date: 2026-12-06
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 04 §3（Detectorの最小契約）・§4（ライフサイクル、運用指標）・§5（上限）、contracts/11 §3、ADR-008（外部Detectorは非同期port、処理特性による分類、dlpの単独利用）、ADR-018（運用指標）、ADR-029（取消しと世代）、ADR-035、INV-16、S09、S11、受入L01・L02

## Context

04 §3は、Detectorを「分類を提案するだけで、開示の権限を持たない」とし、次を定める。

- **結果:** ok（findings）・error・unsupported・timeoutの4つ。
- **位置:** UTF-16のhalf-open offset。
- **優先順位:** 必須Detectorのerror・timeout・unsupportedはblock、block > redact > allow。
- **redact:** 重なる範囲は和集合にして、後ろから置換する。
- **上限:** 本文64 KiB、findings 512、Detector 4、同時実行2（04 §5）。

ADR-008は、`@accesskit/dlp`をcoreに依存させず、既存の認可基盤を持つホストが単独で使えるようにすると決めた。また、必須検査を任意検査へ格下げする設定・分岐を持たないとした。

D2-01は、そのportと結果の統合（01 §5「Detector port、結果統合、上限」）を作る。定型Detectorの採否はD2-02、budget・timeout・精度のGateはD2-03である。

## Decision（提案）

### 1. パッケージとport

- 製品パッケージ`@accesskit/dlp`を新設する（private）。
  - 依存なし、coreにも依存しない。
  - check-boundariesではpure（時計・乱数・Node/DOMの型なし）。
- **port:** contracts/11 §3の`Finding`・`DetectionResult`・`DetectorPort`をそのまま型にする。`signal`だけは`AbortSignalLike`（AbortSignalの部分型）にする。
- **登録:** ホストはDetectorを`{ id, version, port }`で登録する。
  - scannerは、profileが名指す集合とちょうど同じDetectorを、同じIDと版で受け取る。過不足や版の違いは、作成時の`TypeError`にする。
  - findingの`detectorId`・`detectorVersion`は、登録と一致しなければならない。

### 2. DLP profile（`compileDlpProfile`）

- **形:** ホストの信頼された設定を、plain JSONとして検査する（自身のdata propertyだけ、キーは完全一致）。

  ```json
  { "profileId": "...", "revision": 1, "direction": "input|output",
    "detectors": [{ "id": "...", "version": "...", "required": true }],
    "classifications": { "contact.phone": "redact", "secret.key": "block" },
    "mask": "[REDACTED]" }
  ```

- **上限:** Detectorは1〜4。分類は1〜64（名前は小文字の点区切りのコード）。maskは空でない印字可能ASCIIで、32文字以下（redactの跡を見えるように残す）。
- **regexはない:** profileはregexや任意のコードを受けない（04 §3「任意regexをポリシーで受けない」）。
- **結果:** 検査に通った物は凍結し、scannerはcompileした物だけを受け取る。失敗は`INVALID_PROFILE`と最初の問題のpath。一部だけ有効にすることはしない。
- **必須と任意:** Detectorごとに`required`で決める。実行時に変える手段はない（ADR-008）。

### 3. 走査と統合（`createScanner(...).scan(text, { signal })`）

1. **本文:** 整形式のUTF-16で、UTF-8で64 KiB以下。違えば、Detectorを呼ぶ前にblockする（`INVALID_TEXT`・`TEXT_TOO_LARGE`。切り詰めない）。長さの検査は上限を超えた時点でやめ、残りは読まない（04 §5の上限の分だけの仕事）。
2. **Detectorの実行:**
   - 同時に2つまで。各Detectorに同じ本文、凍結した`{ direction, profileId }`、ホストのsignalを渡す。
   - 結果は検査してから複製する。次のどれかなら、そのDetectorの失敗（`invalid`）とし、findingsとしては使わない。
     - 形の違い、accessor、余分なキー。
     - IDか版の不一致。
     - 範囲外・空・逆順の範囲、surrogate pairの中の位置、非整数。
     - 有限でないscore。
   - throwとrejectは`error`。
3. **締切と取消し（ADR-029）:** 締切はホストのsignalが持ち、パッケージはtimerを持たない（ADR-043のadapterと同じ）。
   - **締切（`TimeoutError`）:** 実行中・未開始のDetectorは`timeout`。
   - **それ以外の中断:** 結果は`aborted`で、本文は返さない。
   - signalの中断後に届いた結果は捨てる。abortのlistenerは、Detectorが決着したら外す。
   - 指標port（ホストのコード）の呼出しの後にも取消しを確かめ、取り消されていればallow・redactの本文を返さず`aborted`にする。
4. **統合**（この順）:
   1. 必須Detectorが`ok`でない → block（`DETECTOR_FAILED`）。
   2. 任意Detectorが`ok`でない → 飛ばし、証跡の`skipped`と指標に残す。
   3. findingsの合計が512を超える → block（一部だけ採用しない）。
   4. profileにない分類 → block（`UNKNOWN_CLASSIFICATION`）。必須・任意を問わない。見つかった物を、知らないまま通さないため。
   5. block → 本文全体をblock（`BLOCK_FINDING`）。
   6. redact → 範囲を併合して（重なる範囲と接する範囲を1つに）、各範囲をmaskで置き換えた新しい本文。
   7. それ以外 → allow（本文はそのまま）。

   本文を返すのはallowとredactだけ。blockedとabortedは本文を持たない。

### 4. 証跡と指標

- **証跡:**
  - 含めるもの: profile（ID・revision・方向）、結果とreasonCode、Detectorごとの状態と件数、使った結果の`<id>@<version>`、`skipped`、effectごとの件数、置換した範囲の数、指標portの失敗の数。
  - 含めないもの: 本文、範囲、profileにない分類名、Detectorの`code`。
- **指標（contracts/11 §3の名前）:**
  - 実行したDetectorごとに`dlp_result`（`detectorId`・`outcome`）。
  - blockごとに`protection_blocked`（`reasonCode`）。
  - ラベルは固定のコードとprofile IDだけ。
  - portがthrow・rejectしても結果は変わらない（ADR-018）。

### 5. このIssueでしないこと

- **Enforcementへの組込み:** 入力DLP・出力DLPを`decideAndSeal`の前後に置き、`ProtectionEvidence`の`detectorVersions`・`findingCount`・`redact`へ反映する（ADR-026・ADR-028）。後続のdeltaで行う（記録の引継ぎ#1）。
- **登録JSONの文字列fieldの走査。**
- **定型Detector**（Secretlint・電話・メール）とcode pointのoffsetの変換: D2-02。
- **Detectorごとの既定の締切**（2秒、全体5秒）・budgetの計測・精度の評価: D2-03（L03〜L05）。

## Alternatives

- **enforcementの`MetricsPort`の型を使う:** dlpがenforcementに依存する。ADR-008の単独利用に反する。構造が同じ部分型を自前で持つ。
- **パッケージ内にDetectorごとのtimerを持つ:** pureの境界を外れ、時刻をホストと二重に持つ。締切はsignalで受け取る（ホストは`AbortSignal.timeout`等で作る）。
- **不正なfindingだけを捨てて残りを使う:** 一部だけを採用する（04 §5「検出の一部だけ採用しない」）。そのDetectorの結果全体を失敗にする。
- **任意Detectorの未知の分類は通す:** 見つかった物の意味を知らずに配送する。blockにする。
- **空のmask:** 置換の跡が消え、利用者が欠落に気付かない。採らない。

## Security invariants

- INV-16: 必須Detectorのerror・timeout・unsupported（と`invalid`）はblock。検出ゼロ（`ok`で空）と区別する（L01）。
- 04 §3: block > redact > allow。blockは本文全体を非配送にし、未検査・一部検査の本文を返さない（L02）。
- S11: 範囲・surrogate・重なりの誤りは、Detectorの失敗かblockになる。正しい範囲だけを置換する。

## Compatibility

- 新しいパッケージ。他のパッケージ・契約・fixtureは変えない。
- ルートの`package.json`（devDependency）・`tsconfig.json`・check-boundaries・package-check・consumerに`@accesskit/dlp`を加える。

## Verification evidence

D2-01（[記録](../measurements/D2-01-detector-port.md)）。

D2-03b（[記録](../measurements/D2-03b-dlp-budget.md)）: 実際の`AbortSignal`での締切（必須はblock、任意はskip、listenerの解放）と、1/16/64 KiB・一覧のページ・病的な本文での計測。Detectorごとの締切（2秒）は、パッケージでなくI/Oを待つadapterが持つ（記録の§4。上の代替案「パッケージ内にDetectorごとのtimerを持つ」と同じ向き）。

D2-03c（[記録](../measurements/D2-03c-dlp-stop-gate.md)）: 参照ホストのrouteへの7通りの停止の注入で、必須はblock、任意はskipと記録、答えないDetectorは締切で返ることを確かめた。scannerの統合と答えの検査への欠陥7件を、routeの試験で検出した。

## Rollback

パッケージを除く。他のパッケージは参照していない。
