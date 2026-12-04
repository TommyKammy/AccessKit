# E1-02 | 世代とcancel ownership

- 実施日: 2026-12-04 JST
- ブランチ: `e1/02-generation-abort-deadline`（main `04257fe`の上）
- 受入:
  - E02（失効と古い非同期結果: epoch・versionの変化で破棄）
  - E04（cancel・abortの再入とtimeout: 古い処理が新しい状態を上書きしない、解放）
- 範囲（backlog）: epoch、late completion、reentry
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3、esbuild 0.28.2

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/enforcement/src/lifecycle.ts`（新規） | `AbortSignalLike`（構造の型）、`signalOf`、`guard`。`guard`は、ホストのcallbackを呼ぶ前にsignalを見て、callbackの待ちをabortと競争させる。待ち終わった後にabortを見て、listenerを外す。内部の`Halt`は公開しない |
| `src/owner.ts`（新規） | `createOwner`（`claim`・`settle`・`release`） |
| `src/common.ts` | `ENFORCEMENT_REASON_CODES`に`ABORTED`・`DEADLINE_EXCEEDED`を追加した。`CallContext`、`FinalCheckContext`、`FinalCheckVerdict`、`finalCheckContextOf`、`runFinalCheck`を加えた（`passesFinalCheck`を置き換え） |
| `src/read.ts` | planの`signal`。callbackに`{ signal }`を渡す。最終チェックに判定の値を渡す。`'stale'`なら1回だけloadから読み直す（判定時のSTALE_CONTEXTと合わせて1回） |
| `src/write.ts` | planの`signal`。commitの前のabortは`refused`（段階`commit`）、最中のabortは`commit_unknown`。`commit_unknown`に`reasonCode`、`WriteCommand`に`accessEpoch`を加えた |
| 参照ホスト | リクエストごとにsignalを渡す（切断、期限`deadlineMs`、既定5秒）。最終チェックで、行を読んだ後に、policy・epoch・version・sessionを比べる。load中の期限切れは503にする |
| 試験 | 新規: `packages/enforcement/test/lifecycle.test.mjs`（9件）、`owner.test.mjs`（3件）、`test/property/lifecycle.property.test.mjs`（2件）。参照ホストに4件。E1-01の試験・性質試験・consumerを、結果の形の追加に合わせた |
| ADR | ADR-029（proposed）を追加した。一覧とREADMEを更新した |

## 2. 仕様（ADR-029）

| 場面 | 結果 |
|---|---|
| 始める前にabort済み | `refused`（`load`）。callbackは1つも呼ばない |
| read: load・refresh・最終チェックの最中にabort | その段階の`refused`。待つのをやめ、callbackが後で返す値・例外は捨てる |
| read: 封印の後、配送の前にabort | `refused`（`final_check`）。結果を作る直前（最後のawaitの後）に見る。最終チェックの後のawaitの間に届いたabortも含む |
| write: commitの前にabort | `refused`。commitが次の段階だったときは、段階`commit`（commitは呼んでいない） |
| write: commitの最中にabort | `commit_unknown`（`reasonCode`は`ABORTED`／`DEADLINE_EXCEEDED`）。後で届いた結果は捨てる |
| write: commitの結果が届いた後にabort | 届いた`committed`・`rejected`は、そのまま採用する。応答だけを出さない |
| 最終チェックが`'stale'` | readは、確定bytesを捨てて1回だけ読み直す（principalを更新し、loadから）。更新がprincipalを返さなければ、古いprincipalに戻らず`STALE_CONTEXT`で拒否する。2回目は`STALE_CONTEXT`で拒否する。writeの応答では、応答だけを出さない |
| abortの理由 | `name`が`TimeoutError`のobjectなら`DEADLINE_EXCEEDED`、それ以外は`ABORTED` |

## 3. 検証

`pnpm test`: **229 tests / pass 229 / fail 0**（E1-01の211件に18件を加えた。うち3件はPRレビューの指摘への対応）。

| 受入 | 主な試験 |
|---|---|
| E04（abortの位置） | 単体: 始める前、load・refresh・最終チェックの最中、同期のcallbackの中、封印の後のabort。callbackが値を後で返す場合と、例外を後で投げる場合を確かめた。どちらも、結果は`ABORTED`で、後のcallbackは呼ばない。listenerは0になり、unhandled rejectionは出ない |
| E04（期限） | 単体: 実際の`AbortSignal.timeout(5)`と、それより遅いload（200 ms）。結果は`DEADLINE_EXCEEDED`で、loadの完了を待たない。実際の`AbortController`。`reason`の5通り（`TimeoutError`のobject・DOMException、文字列、なし、getterの例外） |
| E04（write） | 単体: 検証の最中のabortは`refused`（`commit`）で、commitを呼ばない。commitの最中のabort（期限を含む）は`commit_unknown`で、後で届いた`committed`は捨てる。同期のcommitが`committed`・`rejected`を返した後のabortは、その結果を採用する。応答の最終チェックの最中のabortは、`committed`のまま応答だけを出さない |
| signalの形 | 単体: 文字列、数値、`null`、`{}`、methodが1つだけのobjectは、`load`の`HOST_ERROR`。callbackは呼ばない |
| E02（最終チェック） | 単体: 最終チェックは、freezeした`{ policyRef, accessEpoch, resourceVersion, signal }`を受け取る。値は判定のものである。writeの応答では、commitした後のversion |
| E02（`'stale'`） | 単体: 行の変更とepochの変更の後の`'stale'`は、refresh・loadの後に新しい行のbytesを配送する（`staleRetry: true`）。なお`'stale'`なら`STALE_CONTEXT`で、3回目のloadはしない。refreshのcallbackがない場合と、判定時の再試行で1回を使った場合も確かめた。writeの応答は`STALE_CONTEXT`で出さない。`WriteCommand.accessEpoch`は、再試行の後の更新したepochになる |
| E04（ownership） | 単体: 新しいclaimは、前のclaimを切り離してから解放する（解放の中では、前のclaimはもう最新でなく、settleできない）。settleは1回だけで、`apply`の中からの再入は何もしない。解放の中からのclaim、`release()`、例外を投げる・関数でない`release`、別のownerのclaim |
| E02・E04（モデル、read） | property: fast-checkのschedulerで、2〜4個の実行の開始とcallbackの完了の順を入れ替えた。各実行で`createOwner`を使い、新しい実行は前の実行のsignalをabortする。ホストの振舞いは、loadの例外と、最終チェックの5通り（`true`、`false`、1回だけ`'stale'`、常に`'stale'`）。次のことを確かめた。<br>・最新のclaimの実行は、abortされず、モデルの結果になり、最後に適用される。<br>・適用の順は、claimの順と同じ（古い結果が新しい結果を上書きしない）。<br>・abortされた実行は配送しない。<br>・終わった実行のcallbackは呼ばれない。<br>・listenerは0になり、unhandled rejectionは出ない |
| E04（モデル、write） | property: 7つのabortの位置（なし、始める前、load、検証、commitの最中、同期のcommit、応答の最終チェック）と、期限かcancelか、応答の有無、後の結果（resolve・reject・なし）、commitの結果を組み合わせた。commitの回数、結果、listener、終わった後のcallbackが、モデルと一致する |
| PRレビューの指摘 | 単体: 同期の最終チェック（とload）がmicrotaskで予約したabortは、その後のawaitの間に届いても配送しない。writeの応答も同じ。`'stale'`の後の更新が`undefined`なら、2回目の最終チェックが受け入れる行でも`STALE_CONTEXT`で拒否する。参照ホスト: 最終チェックが行を読んでいる間に役割を外すと、404（`NO_GRANT`）。3件とも、修正前のcodeでは失敗することを確かめた |
| 参照ホスト | 次の3件を加えた。<br>・loadと応答の間に役割を外すと、最終チェックがepochの変化を見つけ、session・行を読み直して404（`NO_GRANT`、`staleRetry: true`）。<br>・loadと応答の間に行が変わると、新しい行で200。<br>・常に変わる行は404（`final_check`・`STALE_CONTEXT`）。<br>・load中に期限が切れると503。遅いloadの完了を待たず、その結果はログに出ない。<br>既存の11件も通る |

- **性質試験の件数:** schedulerを使う性質試験は時間がかかるため、`AK_RUNS`の1/10（最低100件）にした。既定では200件である。
- **生成の分布:** readでは、abortされた実行、最新より前に完了した実行、`'stale'`の後に配送した実行が、それぞれ性質試験の件数の5%を超える。writeでは、7つのabortの位置がすべて現れる。どちらも試験の中で確かめた。
- **別の件数・seed:** `AK_RUNS=20000`（2,000件、約1秒）、`AK_SEED=7`（200件・2,000件）でも全件成功した。
- **時間制限:** 非同期の試験には時間制限を付けた（単体10秒、性質試験60秒）。callbackを待ち続ける欠陥が、試験の停止ではなく失敗になるようにするためである。

## 4. 実tarball consumer（Q03）

`pnpm run package:check`: **ok**。

- **tarball:** enforcementは14ファイル、9,530 bytes。dependencyは0、peerはcoreとprotector-jsonである。
- **consumer（実行）:**
  - F01〜F32のreadのallow 7件のそれぞれで、Node自身の`AbortController`と`AbortSignal.any([..., AbortSignal.timeout(5000)])`を使い、2つの実行を`createOwner`で競わせた。
  - 古い実行は`load`の`ABORTED`、新しい実行は`deliver`になった。settleは、新しい実行だけが成功した（`cancelled: 7`）。
  - updateのallowで、`WriteCommand.accessEpoch`が判定のepochであることを確かめた。
- **consumer（型）:**
  - 公開した`.d.ts`で、次のことを確かめた。
    - `commit_unknown`の`reasonCode`と、`refused`の段階`commit`。
    - `FinalCheckContext`と`FinalCheckVerdict`（`'retry'`は型の誤り）。
    - `Owner`。
    - DOM・Nodeの`AbortSignal`の形が`AbortSignalLike`に代入できること。
    - `{ aborted: false }`だけでは型の誤りになること。
  - 使い捨ての検査（lib `es2023`・`dom`）で、本物の`AbortSignal`（`new AbortController().signal`、`AbortSignal.timeout`、`AbortSignal.any`）が`AbortSignalLike`に代入できることも確かめた。
- **bundle（esbuild、neutral、minify、gzip -9）:**

| bundle | 内容 | bytes | gzip | 予算 |
|---|---|---:|---:|---|
| enforcement | enforcement + protector-json + core | 19,892 | 6,401 | — |
| json-protection-profile | core + provider-casl + protector-json + enforcement | 100,732 | 21,807 | 100 KiB（暫定。08 §2） |

E1-01と比べて、json-protection-profileのgzipは686 bytes増えた。

## 5. 試験が欠陥を検出すること

lifecycle・owner・common・read・writeと参照ホストに、33通りの欠陥を1つずつ入れた。enforcementの試験（性質試験は`AK_RUNS=300`）と参照ホストの試験を実行すると、**33通りすべてで失敗した**。

| 区分 | 欠陥 |
|---|---|
| guard | abort済みのsignalでcallbackを呼ぶ。待ちを競争させない（callbackを待つ）。abortの後に届いた値を使う（非同期・同期）。listenerを外さない。後のrejectionを処理しない。listenerを加える前のabortを見落とす |
| signal | 期限とcancelを区別しない。signalでない値を受け付ける。callbackにsignalを渡さない |
| 最終チェック | `'stale'`を配送とする。最終チェックがないときにabortを見ない。abortを`HOST_ERROR`にする。contextをfreezeしない |
| readの再試行 | 再試行の上限がない。`'stale'`の後にprincipalを更新しない。判定時の再試行と回数を分けない。更新したprincipalを使わない。abortを`HOST_ERROR`にする |
| write | commitを競争させない。届いた結果をabortで捨てる。commitの前のabortを`commit_unknown`にする。abortの後に応答を封印する。commandのepochをplanのものにする。応答の`'stale'`を`FINAL_CHECK_FAILED`にする |
| owner | 切り離す前に解放する。`apply`の後にsettle済みにする。settle済みの実行を解放する。解放の例外を外に出す。最新でないclaimのsettleを受け付ける |
| 参照ホスト | versionを比べない。epochを比べない。signalを渡さない |

- **応答の`'stale'`:** 最初の変異（`'stale'`の分岐を消す）は、型の誤りでbuildできなかった（`'stale'`は応答の理由コードでない）。型の合う形（`FINAL_CHECK_FAILED`にする）に直した。
- **待ち続ける欠陥:** 最初の実行では、5通り（競争させない、listenerを加える前のabort、再試行の上限なし、callbackにsignalを渡さない、commitを競争させない）が、試験の失敗ではなく停止になった。次のように直し、33通りすべてを、もう一度、失敗として検出することを確かめた。
  - 非同期の試験に時間制限を付けた（単体10秒、性質試験60秒）。
  - 試験の待ちに上限を付けた。
  - 上限のない再試行は、microtaskだけで回り続けて時間制限も効かない。そのため、性質試験と参照ホストの試験で、3回目のload（2回目の再試行）を失敗にした。

## 6. 性能

使い捨てのscriptで計測した。E1-01と同じ入力と方法である。

- **入力:** typedのcatalogで、agentのread（確定bytesは12,475 bytes）。writeは2 fieldの入力で、commitはすぐに`committed`を返す。
- **方法:** callbackはasync。2,000回のwarmupの後、20,000回を測った。2回実行した。
- **signalの有無:**
  - 「signal」は、abortしない1つの`AbortController`のsignalを共有した場合。
  - 「per-request」は、参照ホストと同じく、リクエストごとに`AbortSignal.any([AbortController, AbortSignal.timeout(5000)])`を作った場合（作る時間も含む）。

| 実行 | 関数 | p50 | p95 | p99 | max |
|---|---|---:|---:|---:|---:|
| 1 | `enforceRead`（signalなし） | 0.0622 ms | 0.0775 ms | 0.1142 ms | 0.2151 ms |
| 2 | `enforceRead`（signalなし） | 0.0623 ms | 0.0711 ms | 0.1122 ms | 0.3823 ms |
| 1 | `enforceRead`（signal） | 0.0625 ms | 0.0770 ms | 0.1092 ms | 0.6081 ms |
| 2 | `enforceRead`（signal） | 0.0627 ms | 0.0761 ms | 0.1087 ms | 0.5864 ms |
| 1 | `enforceRead`（per-request） | 0.0660 ms | 0.0810 ms | 0.0896 ms | 1.0271 ms |
| 2 | `enforceRead`（per-request） | 0.0663 ms | 0.0810 ms | 0.0878 ms | 0.9357 ms |
| 1 | `enforceWrite`（signalなし） | 0.0130 ms | 0.0149 ms | 0.0173 ms | 0.2979 ms |
| 2 | `enforceWrite`（signalなし） | 0.0131 ms | 0.0164 ms | 0.0179 ms | 0.1849 ms |
| 1 | `enforceWrite`（signal） | 0.0136 ms | 0.0156 ms | 0.0190 ms | 0.2037 ms |
| 2 | `enforceWrite`（signal） | 0.0136 ms | 0.0171 ms | 0.0188 ms | 0.2037 ms |

- **signalによる増分:** 1回のreadで、p50の増分は約0.004 ms（per-request、signalを作る時間を含む）である。08 §2の投影の予算（10 KiB、p95 2 ms）の中にある。
- **E1-01との比較:** signalなしの`enforceRead`のp50（約0.062 ms）は、E1-01の記録（約0.054 ms）より大きい。最終チェックのcontextを作ること、loopで読み直せる形にしたことの分と考えられるが、別の日の計測なので切り分けていない。
- **範囲:** ホストのDB・ネットワークの時間は含まない。開発機の値なので、本番環境へ一般化しない。

## 7. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | 最終チェックの時点を、読取の認可確定点として記録する（03 §2）。`ABORTED`・`DEADLINE_EXCEEDED`・`'stale'`の再試行・`commit_unknown`の理由を、監査evidenceとMetricsPortの指標に出す | E1-03（E03、E05、ADR-018） |
| 2 | DetectorのAbortSignal（contracts/11の`DetectorPort`）と、その前後の世代・残り時間の検査は、`guard`の位置に入れる。Detectorのdeadline（2秒、全体5秒）は、ホストのsignalと合わせる | D2 |
| 3 | writeのroute: transaction内で`WriteCommand.accessEpoch`とresource versionを再検証する。`commit_unknown`の後に、operation resultを照会する | I1-04、I1-05 |
| 4 | 参照ホストの期限（既定5秒）と、503の扱い（ADR-023との整合） | I1（参照SQLite host） |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 8. 依存差分

外部依存の追加はなく、lockfileの差分もない。

## 9. 安全上の残余リスク・未検証

- **同期のcallbackは止められない:** abortで止められるのは、待ちの間だけである。同期で長く動くcallback（重い計算、同期のDB）は、終わるまで止まらない。終わった後にabortを見て、その結果は捨てる。
- **Abortを無視したcallbackの処理は続く:** 合成は待つのをやめるが、ホストの処理（DBのquery、外部の呼出し）は、ホストがsignalで止めない限り続く。止めるのはホストの責任である（`CallContext.signal`）。
- **commit_unknown:** commitの最中のabortで、commitしたかどうかが分からなくなる。operation resultの照会はI1で作る。
- **最終チェックの中身:** 何を比べるか（policy・epoch・version・session）は、ホストが決める。合成は、判定の値を渡し、`'stale'`の扱いを決めるだけである。
- **期限の時計:** 期限は、ホストの`AbortSignal.timeout`（プラットフォームのtimer）に任せる。合成は時刻を読まない。
- **ownershipの範囲:** `createOwner`は、1つのownerの中の順序だけを守る。複数のprocess・tabの間の順序は扱わない。
- **ADR-029はproposed:** 採否はPOが決める。
