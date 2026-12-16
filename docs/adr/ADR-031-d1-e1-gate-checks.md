# ADR-031 | D1/E1 Gateの判定: 統合の負の試験は手書きのpolicyモデルとも照合し、性能・memoryの予算をCIで判定する

- Status: accepted（DOC-01、2026-12-05 PO決定。根拠: E1-04の統合の負の試験と`pnpm run bench`（独立3 run）をCIで毎PR実行。欠陥注入で両方が失敗を検出することを確認済み）
- 経緯: proposed（E1-04、2026-12-04。採否はPO）
- Date: 2026-12-04
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 08 §2（性能の仮目標・測定条件）、08 §4（D1/E1 Gate）、ADR-011（実tarball consumer）、ADR-020（`node:test`）、ADR-028〜030（Enforcement）、12 INV-08〜11・INV-14

## Context

08 §4のD1/E1 Gateは「D/E系（E05含む）、出力閉鎖・エラー時非配送。未許可field漏えい0、未検査データ配送0」である。E1-01〜E1-03までに、部品ごとの単体・性質試験と、参照ホストの個別の試験はそろった。Gateとして判定するには、次の3つが足りなかった。

- **統合の負の試験の期待値:** 参照ホストの試験の期待値は、library（`authorize`・`protectRead`）で作っていた。hostとoracleが同じlibraryを使うため、libraryの誤り（mandatory denyの無視、未許可fieldの投影、maskの不適用など）は、hostの応答とoracleの両方に同じように現れ、検出できない。
- **性能の測定条件:** これまでの性能値は、各Issueで一時的なscriptで測った1回の値である。08 §2の「少なくとも3回の独立run、warm測定1000回、raw samplesを保存」を満たしていない（A1-06の残余リスク）。
- **memory:** 08 §2は「baseline、最大入力・並列上限、連続1000回＋cleanup後のheap/RSSを比較。無限のleak proofとはしない」とする。数値の目標はなく、まだ測っていない。

## Decision

### 1. 統合の負の試験（`examples/reference-host/test/gate.test.mjs`）

実loopback HTTPと実SQLiteの参照ホストに、すべての主体（9）×要求するすべての行（7）×3つのprofile（plain・mask・block）×注入した障害（9）を送る（1,944件）。

**障害:**

- なし
- 指標portの例外
- loadの例外
- 最終チェックの例外
- 型の違う行
- 1回だけ変わる行
- 毎回変わる行
- 期限切れ
- policyなし

**照合:** 各応答を、2つの期待値と照合する。

- **libraryの期待値:** 同じ行に対する`authorize`と`protectRead`。200の本文が、確定bytesとbyte単位で一致することを確かめる（未検査データ配送0）。
- **policyの期待値（`model`）:** 例のpolicyとprofileを、試験の中で手で書き写したもの。`@accesskit/core`・`@accesskit/protector-json`を使わない。どの応答が200で、どのfieldにどの値を出すかを決める。
  - これと違うfield・値は、漏えいとして数える（未許可field漏えい0）。
  - 200でない応答は、`code`と`correlationId`だけで、行の値を含まない。

ログは、IDと行の値を含まないことを確かめる。

### 2. 性能のGate（`pnpm run bench`、`scripts/bench.mjs`）

**実行の仕方:**

- 独立した3つの子process（`node --expose-gc`）を、順に動かす。
- 各scenarioは、warm-up 1000回の後、1000回を測る。
- 予算は、runごとのp95で判定する。p50・p99・maxも記録する。

**予算（08 §2）:**

| scenario | 予算 |
|---|---|
| hot authorize（典型の32 rules×4条件、CASL。`eqPrincipalId`なし／grantの半数が`eqPrincipalId`） | p95 ≤ 1 ms |
| 10 KiBの登録済みDTOの投影 | p95 ≤ 2 ms |

**記録だけ（予算なし）:**

- `protectRead`
- ホストの形の`enforceRead`（requestのcontrollerと期限、非同期のloadと最終チェック、指標port、evidenceのJSON化）
- 応答つきの`enforceWrite`
- 1 MiB（出力の上限）の`enforceRead`

`--raw <file>`で、全sampleを保存する。

### 3. memoryの判定（08 §2に数値がないため、ここで決める）

- **連続実行:** AuthZ profile（`authorize`）とJSON protection profile（`enforceRead`）で、gc後のheapを3点で測る（baseline、1000回の後、さらに1000回の後）。2回目の1000回でのheapの増加は、1 MiB未満とする。1回あたり1 KiBを保持すれば、この閾値を超える。
- **並列:** 1 MiBの応答の`enforceRead`を64件同時に動かすbatchを、2回行う。cleanupの後に、次の2つを満たすこと。
  - 応答のbufferが残らない（arrayBuffersの増加が、応答1件分未満）。
  - heapの増加は1 MiB未満。
- **RSS:** 記録だけで、判定しない（OSに返されないため）。
- leakがないことの証明ではない。

### 4. 失敗の条件とCI

次のどれでもGateは失敗する（08 §2）。

- 結果がおかしい（配送されない、など）。
- unhandled rejection。
- 子processの例外。
- 10分のtimeout。

CI（ubuntu-24.04。CI-01（2026-12-16）までは macos-15 でも）は、PRごとに`pnpm run bench`を実行する（約40秒）。CIの共有runnerは遅く、ばらつくため、記録する値は開発機で測ったものとし、CIでは予算だけを判定する。

## Alternatives

- **libraryだけを期待値にする:** hostの合成の誤りは見つかる。しかし、hostとoracleが共有するlibraryの誤りは見つからない。却下。
- **手書きのモデルだけにする:** モデルは値とfieldを決めるが、bytesの並び・escapeまでは書かない。未検査データ配送0（確定bytesとの一致）を判定するため、両方を使う。
- **性能を記録だけにする（予算で失敗させない）:** 08 §2の予算と失敗の条件に合わない。予算を超えても、誰も気付かない。却下。
- **`pnpm test`の中で測る:** `node --test`は試験fileを並列に動かすため、時間がほかの試験の影響を受ける。却下。別のscriptと別processで測る。
- **memoryの増加を0とする:** gcやJITのばらつき（数十KB）で失敗する。却下。
- **nightlyだけでbenchを動かす:** 約40秒なので、PRごとに動かす。性能の後退を、マージの前に見つけるため。

## Security invariants

- **INV-08・INV-09:** 未許可fieldは、手書きのモデルとの照合で、0件であることを確かめる。libraryの誤りを含む。
- **INV-10:** 200の本文は、確定bytesと一致する。障害のどの組み合わせでも、検査していないデータを配送しない。
- **INV-11:** 行が変わる障害と、最終チェックの失敗では、古い判定で配送しない。
- **INV-14:** ログに、IDと行の値がない。拒否の本文は、固定の2つの鍵だけである。

性能・memoryの予算を、検査を省いて達成してはならない（08 §2）。benchのscenarioは、検証・最終チェック・evidenceを含む。

## Compatibility

- **製品packageのコードと公開API:** 変えない。
- **追加したもの:**
  - script `bench`
  - CIのstep
  - 参照ホストの試験
  - 計測記録（raw samples、SBOM）

## Verification evidence

E1-04（`docs/measurements/E1-04-integration-gate.md`）:

- 統合の負の試験: 1,944件で、漏えい0、未検査配送0。
- 独立3 runの予算判定とmemoryの判定。
- 欠陥注入: 試験とbenchが、注入した欠陥を検出することを確かめた。

## Rollback

benchのCIのstepを外せば、E1-03までと同じである。gate.testは、参照ホストの試験の追加だけである。
