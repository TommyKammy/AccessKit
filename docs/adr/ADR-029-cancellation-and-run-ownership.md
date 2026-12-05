# ADR-029 | Enforcementは、リクエストのAbortSignalと最終チェックの世代で、遅れた結果・失効した結果を採用しない

- Status: accepted（DOC-01、2026-12-05 PO決定。根拠: E1-02の単体試験・schedulerによる非同期のモデル試験・欠陥注入、E1-04 Gate）
- 経緯: proposed（E1-02、2026-12-04。採否はPO）
- Date: 2026-12-04
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 04 §4（ライフサイクル）、03 §2（返却直前の最終チェック、原則1回の再試行）、03 §4（transaction内の再検証）、06 S05・S21・S23、12 INV-11、ADR-016（二層のaccess epoch）、ADR-028（Enforcementの合成）

## Context

04 §4のライフサイクルは、次のことを求める。

- リクエストごとに、scope、epoch、policy ref、deadline、AbortSignalを捕捉する。
- 外部の呼出しの前後で、世代と残り時間を検査する。外部の呼出しはAbortを無視し得るため、失効した結果を採用しない。
- タイムアウトの後に、listener、timer、bufferを解放する。
- 非同期のcallbackや監査通知からの再入で、確定した状態を上書きしない。

受け入れの基準は次の2つである。

- E02（失効と古い非同期結果）: epochやversionが変わったら、結果を破棄する。
- E04（cancel・abortの再入とtimeout）: 古い処理が新しい状態を上書きしない。解放する。

S23の対策は、「ownership tokenを先に切り離し、古い結果を破棄する」である。08 §1は、これらを「テストschedulerの制御下で有限ケース」として検証することを求める。

E1-01（ADR-028）の`enforceRead`・`enforceWrite`は、ホストのcallbackを順に`await`する。そのため、次の問題があった。

- **待ち続ける:** callbackが終わらないと、合成も終わらない。cancelや期限で止める手段がない。
- **最終チェックに材料がない:** 最終チェックは引数を受け取らない。判定に使ったepoch・version・policyを、ホストが別に覚えておく必要がある。変化を見つけても、拒否するしかない（03 §2の「新snapshotで1回だけ再試行」ができない）。
- **commandにepochがない:** writeのcommandは、判定に使ったepochを持たない。transaction内で、どのepochと比べればよいかが分からない（STALE_CONTEXTの再試行の後は、planのepochとも違う）。
- **古い実行が上書きする:** 同じ対象への新しい実行が始まっても、古い実行の結果が後から届いて、ホストの状態を上書きし得る。

## Decision

### 1. リクエストのsignal

`ReadPlan`・`WritePlan`に、任意の`signal`（`AbortSignalLike`）を加える。

- **`AbortSignalLike`:** `aborted`、`reason`、`addEventListener`・`removeEventListener`（`'abort'`）だけの構造の型である。DOMとNodeの`AbortSignal`はこの型に代入できる。packageは、DOMの型もNodeの型も持たないままにする。
- **期限:** ホストが`AbortSignal.timeout(ms)`で表す。cancelと合わせるときは`AbortSignal.any([...])`を使う。合成は、自分のtimerを持たない。
- **理由コード:**
  - abortの`reason`が`name === 'TimeoutError'`のobjectなら、`DEADLINE_EXCEEDED`。
  - それ以外は`ABORTED`。
  - `reason`を読むときに例外が出たら、`ABORTED`。
  - この2つを`ENFORCEMENT_REASON_CODES`に加える。
- **signalでない値:** `signal`が`undefined`でも、listenerのmethodを持つobjectでもなければ、`load`の`HOST_ERROR`にする。callbackは1つも呼ばない。
- **callbackへの引数:** すべてのcallbackに、`{ signal }`（`CallContext`）を渡す。ホストは自分の処理（DBのquery、fetch）を止められる。止めなくてもよい。

### 2. signalの検査（`guard`）

ホストのcallbackを呼ぶたびに、次のようにする。

1. **呼ぶ前:** signalがabort済みなら、呼ばない。
2. **待つ間:** callbackのpromiseとabortを競争させる。abortしたら、すぐに待つのをやめる。callbackが後で返す値や例外は捨てる。後のrejectionは、合成の側で処理済みにする（unhandled rejectionにしない）。
3. **待ち終わった後:** abortしていたら、届いた値は使わない（Abortを無視したcallbackの値）。
4. **解放:** 自分のabort listenerは、待ちが終わるたびに必ず外す。終わった実行は、signalに何も残さない。

| 段階 | abortの扱い |
|---|---|
| read: load・refresh・final_check | その段階の`refused`（`ABORTED`／`DEADLINE_EXCEEDED`）。後のcallbackは呼ばない |
| read: 封印の後 | 結果を作る直前（最後のawaitの後、間にawaitなし）にsignalを見る。最終チェックの後のawaitの間に届いたabortでも、配送しない |
| write: commitの前 | `refused`。commitが次の段階だったときは、段階を`commit`にする（commitは呼んでいない） |
| write: commitの最中 | `commit_unknown`（`reasonCode`は`ABORTED`／`DEADLINE_EXCEEDED`）。待つのをやめ、後で届いた結果は捨てる |
| write: commitの結果が届いた後 | 届いた`committed`・`rejected`は、そのまま採用する（commitはホストのtransactionの結果）。commitした後のabortでは、応答だけを出さない（`responseRefused`）。応答も、結果を作る直前にsignalを見る |

`commit_unknown`に`reasonCode`（`HOST_ERROR`、`ABORTED`、`DEADLINE_EXCEEDED`）を加える。ホストが、operation resultを照会する理由を記録できるようにするためである。

### 3. 最終チェックの世代（E02）

- **最終チェックの引数:** 最終チェックは、`FinalCheckContext`を受け取る。中身は、確定bytesの根拠になった判定の`policyRef`、`accessEpoch`、`resourceVersion`と、`signal`である。値はdecisionのevidenceから取り、freezeする。ホストは、これらを現在の値と比べる。
- **最終チェックの答え:**
  - `true`: 配送する。
  - `'stale'`: epoch・version・policyが変わった。
  - それ以外（`false`を含む）: 配送しない（`FINAL_CHECK_FAILED`）。
- **readの`'stale'`:** 確定bytesを捨てる（03 §2「バッファ破棄」）。再試行がまだ使われていなければ、ホストのprincipalを更新し、loadからもう1回だけ行う。更新のcallbackが`undefined`（principalがない）を返したら、古いprincipalには戻らず、`final_check`の`STALE_CONTEXT`で拒否する。2回目も`'stale'`なら、`final_check`の`STALE_CONTEXT`で拒否する。再試行は、判定時のSTALE_CONTEXTと合わせて1回までである（03 §2「原則1回まで」）。
- **writeの応答の`'stale'`:** commitは繰り返せないので、応答だけを出さない（`responseRefused: final_check / STALE_CONTEXT`）。
- **`WriteCommand.accessEpoch`:** writeの判定に使ったepochを、commandに入れる。ホストは、transaction内で、これと現在のepochを比べる（03 §4）。STALE_CONTEXTで再試行した後は、更新したepochになる。

### 4. 実行のownership（E04、S23）

`createOwner()`を加える。同じ対象への実行のうち、最新のものだけが結果を適用する。

- **`claim(release?)`:** 新しい実行を始める。まず、前の実行を切り離してから（S23）、前の実行の`release`（通常は`AbortController.abort()`）を呼ぶ。
  - `release`の例外は無視する。
  - `release`の中で`claim`すると、そのclaimが最新になり、外側のclaimは順に解放される。
- **`settle(claim, apply)`:** 結果を適用する。`claim`が最新で、まだsettleしていないときだけ、`apply`を呼ぶ。
  - `apply`を呼ぶ前に、settle済みにする。そのため、`apply`の中からの再入や、遅れたcallbackからのsettleは、何もしない。
  - settle済みの実行は、次のclaimで解放しない。
- **`release()`:** 最新の実行を切り離して、解放する。
- **pure:** timerもsignalも自分では作らない。何を解放するかは、ホストが渡す。

### このIssueで扱わないこと

- **監査のevidenceと指標（E1-03）:** 「最終チェック時点を読取の認可確定点として記録」（03 §2）も、E1-03のevidenceで扱う。
- **DLPのDetector（D2）:** deadline（2秒、全体5秒）と、その前後の世代の検査。`DetectorPort`はAbortSignalを受け取る（contracts/11）。D2で、この`guard`の位置に加える。
- **writeのroute（I1）:** 参照ホストのwriteのrouteと、transaction内でのepochの再検証。

## Alternatives

- **planに`deadline`（時刻）を持たせ、合成がtimerを作る:**
  - 合成がtimerを持つと、Node・DOMの型か、clockのportが要る。
  - 解放の責任も増える。
  - ホストは`AbortSignal.timeout`と`AbortSignal.any`で同じことを表せる。
  - 却下。
- **abortの後も、callbackの完了を待つ:** Abortを無視するcallbackでは、実行が終わらない。期限は守れず、遅れた結果を使う危険も残る。却下。
- **commitの最中のabortでも、commitの結果を待つ:** 期限を過ぎても応答できない。待つのをやめて`commit_unknown`にし、ホストがoperation resultを照会する（04 §4）。却下。
- **最終チェックは今の形（引数なし、真偽値）のまま:**
  - 判定に使った値を、ホストが別に覚えなければならない。
  - 再試行（03 §2）も、ホストごとに実装することになる。
  - 却下。
- **合成が現在のepoch・versionを読み、自分で比べる:**
  - 現在の値を読むcallbackがもう1つ要る。
  - sessionの有効性の判定は、どのみちホストに残る。
  - 比べる材料を渡し、判断はホストに任せた。
- **ownershipをEnforcementの外（ホストの実装）に任せる:** S23の「先に切り離す」順序と、settleの1回性を、ホストごとに実装することになる。却下。

## Security invariants

- **INV-11:** epoch・version・policyが変わった後の古い判定では、返却もcommitもしない（最終チェックの`'stale'`、`WriteCommand.accessEpoch`）。遅れて届いた非同期の結果は採用しない（signalとの競争、待ち終わった後のabortの検査）。
- **E04:** 新しい実行が、古い実行を先に切り離す。古い実行の結果は、新しい状態を上書きしない。終わった実行は、listenerを残さない。
- **INV-01:** abort・期限・最終チェックの失敗は、どれも配送やcommitにならない。commitの最中のabortは、`committed`とも`rejected`とも報告しない。

脅威は、S05（権限失効中に、古い応答・更新を確定）、S21の一部（旧epoch）、S23（abortの再入、late result）である。

## Compatibility

- **contracts/11:** 型は変えない。
- **`@accesskit/enforcement`の公開の型・値の追加:**
  - 型: `AbortSignalLike`、`HaltReasonCode`、`CallContext`、`FinalCheckContext`、`FinalCheckVerdict`、`Owner`、`Claim`。
  - 値: `createOwner`。
  - planの`signal`。
- **ADR-028（proposed）の結果の形の変更:**
  - `commit_unknown`に`reasonCode`を加えた。
  - `WriteStage`に`commit`を加えた。
  - `WriteCommand`に`accessEpoch`を加えた。
  - callbackは`CallContext`、最終チェックは`FinalCheckContext`を受け取る（引数を使わないcallbackは、そのまま動く）。
  - 最終チェックは`'stale'`を返せる。
- **参照ホスト:**
  - リクエストごとに、切断と期限（既定5秒）のsignalを渡す。
  - 最終チェックで、行を読んだ後に、policy・epoch・version・sessionを比べる（行を読む間の失効も見つける）。
  - load中の期限切れは503にする。

## Verification evidence

E1-02（`docs/measurements/E1-02-generation-and-cancellation.md`）:

- 単体試験。
- 非同期のモデル試験。fast-checkのschedulerで、並列の実行の開始と完了の順を入れ替える。writeでは、各段階でabortさせる。
- 実tarballのconsumer（実際の`AbortController`と`AbortSignal.timeout`）と型。DOMの`AbortSignal`が`AbortSignalLike`に代入できることも確かめた。
- 参照ホスト（失効、行の変更、期限）。
- 欠陥注入。

## Rollback

- **signalを渡さない場合:** E1-01と同じく、callbackの完了を待つ。
- **最終チェックが`true`か`false`だけを返す場合:** E1-01と同じ（`'stale'`の再試行は起きない）。
- **ownershipを使わない場合:** 結果の適用の順序は、ホストの責任に戻る。
