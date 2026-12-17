# CI-02 | 性質試験をすべてAK_SEED・AK_RUNSに従わせる

- 実施日: 2026-12-17 JST
- ブランチ: `ci/02-property-seeds`（main `ba7bc00`の上）
- 位置付け: 外部レビューの指摘M-1（[DOC-09](DOC-09-external-review.md) §3・§4.1）。G1-02dの前に置くdeltaの1つ目である。
- 関係: A1-06（CIの導入と`AK_SEED`・`AK_RUNS`）、I3-03b（欠陥注入のrunner）、07 §4

## 1. 問題

CIは、`AK_SEED`（20261203）と`AK_RUNS`（PRで2,000、Nightlyで20,000）を設定している。A1〜I3の性質試験（`test/property/`、参照ホスト、`equivalence.pg.mjs`）は、`test/support/fixtures.mjs`から2つを読む。

D2以降に足した12ファイルの性質試験（`fc.assert` 20か所）は、どちらも読んでいなかった。

- **seedを固定しない:** 実行ごとに違う入力を試す。欠陥注入の結果も、実行ごとに変わりうる（G1-02bの記録の#2は、1回目に検出し、2回目に見逃した）。
- **回数を数字で固定する（100〜5,000）:** Nightlyの20,000回の探索が、DLP・JWT・Gatewayに届かない。

## 2. 変更範囲

| ファイル | 内容 |
|---|---|
| `test/support/runs.mjs`（新規） | `SEED`・`RUNS`・`runsOf(base)`・`params(base)`。値は環境変数から読み、整数でない値・範囲外の値は試験を止める（以前の`Number(...)`は`NaN`を通した） |
| `test/support/fixtures.mjs` | `SEED`・`RUNS`を`runs.mjs`から再exportする。読み方を1つにした |
| 12ファイルの性質試験 | 20か所の`{ numRuns: N }`を`params(N)`に、引数のなかった2か所を`params(100)`（fast-checkの既定と同じ回数）にした |
| `test/scripts/property-seeds.test.mjs`（新規） | 試験ファイルの`fc.assert`を検査する（§3） |

12ファイル:

- `packages/dlp/test/profile.test.mjs`・`scan.test.mjs`
- `packages/dlp-detectors/test/detectors.test.mjs`
- `packages/dlp-secretlint/test/secretlint.test.mjs`
- `packages/enforcement/test/dlp.test.mjs`
- `packages/protector-json/test/draft.test.mjs`・`internals.test.mjs`
- `packages/identity-jose/test/verify.test.mjs`
- `packages/gateway/test/bearer.test.mjs`・`concurrency.test.mjs`・`gateway.test.mjs`・`json.test.mjs`

### 回数の決め方

各試験は、今の回数を「既定の`AK_RUNS`（2,000）のときの回数」として持つ。`params(300)`は、`AK_RUNS=2000`で300回、`AK_RUNS=20000`で3,000回である（`AK_RUNS / 2000`の比で増減し、下限は1）。

- PRのCIとローカルの既定では、回数は今と同じである。試験の時間は変わらない。
- Nightlyでは10倍になる。
- `test/property/`のように`AK_RUNS`をそのまま使う形にしなかった。実HTTPの試験（Gateway）や鍵の生成のある試験（JWT）は、1回が重い。今の回数は、それに合わせて選んである。

## 3. 再発の検査

`test/scripts/property-seeds.test.mjs`は、`test/`と各パッケージ・exampleの`test/`の`.mjs`をすべて読み、`fc.assert`を呼ぶファイルについて次を確かめる。

- `test/support/runs.mjs`か`fixtures.mjs`をimportしている。
- どの`fc.assert`にも、2つ目の引数（パラメーター）がある。
- `numRuns`・`seed`を数字で書いていない。

呼出しの引数は、文字列・template・正規表現・コメントを飛ばして数える。検査の自身の試験として、各違反を合成のソースで検出し、括弧やカンマを含む文字列・正規表現で誤らないことを確かめた。

- 見つかった`fc.assert`は52か所（検査の自身の試験を除く）。
- 12ファイルの1つを元の`{ numRuns: 400 }`に戻すと、この検査が失敗した（確かめてから戻した）。

## 4. 確認

### 4.1 回数と環境変数

12ファイル（126件）を、`AK_RUNS`を変えて流した。

| `AK_RUNS` | 結果 | 時間（壁時計） |
|---|---|---|
| 1 | 126/126 | 約2.3秒 |
| 既定（2,000） | 126/126 | 約2.3秒 |
| 20,000 | 126/126 | 約6.8秒 |

- `AK_RUNS=abc`では、`AK_RUNS must be an integer from 1 to 1000000`で止まった。
- 12ファイルの時間の大部分は、性質試験以外の部分である。Nightlyで10倍にしても、数秒の増加にとどまる。

### 4.2 同じseedで同じ結果

G1-02bの記録の#2（空の段を認める）を`route.ts`に入れ、Honoとの一致の性質試験（`the gateway and Hono agree on every path`）だけを流した。確かめた後、`route.ts`を戻した。

| seed | 結果 |
|---|---|
| 既定（20261203） | 3回とも通った（この性質試験は、この欠陥を見逃す） |
| 1 | 3回とも失敗し、反例は3回とも同じ（`{ seed: 1, path: "31" }`、`[["v1","tickets","."],"GET"]`） |
| 1〜4 | 失敗 |
| 5・6 | 通った |

- 結果は、seedだけで決まるようになった。
- この欠陥は、G1-02bで固定の例（`/v1/tickets/`）を足してあるので、欠陥注入では既定のseedでも検出される（§4.3）。性質試験だけで見つけるかどうかは、seedによる。
- 既定のseedで見逃す欠陥は、Nightly（回数が10倍）でも同じseedを使う。seedを変えて探すには、`AK_SEED`を変えて流す。

### 4.3 欠陥注入

12ファイルの試験を使う欠陥のリストを、変更の上で流した（PostgreSQLを使うI3のリストは、`fixtures.mjs`の値が変わらないので流していない）。

`node scripts/fault-injection.mjs <ID> --allow-dirty --json <file>`を、1つずつ順に流した。

| リスト | 結果 | 時間 |
|---|---|---|
| D2-02d | 6/6を検出 | 4秒 |
| D2-03a | 16/16を検出 | 8秒 |
| D2-03b | 5/5を検出 | 8秒 |
| D2-03c | 8/8を検出 | 36秒 |
| G1-01b | 18/18を検出 | 15秒 |
| G1-01c | 16/16を検出（等価の印1件は、今までどおり検出されない） | 22秒 |
| G1-02b | 35/35を検出 | 106秒 |
| G1-02c | 22/22を検出 | 63秒 |

- 見逃し・`broken`は0件である。各リストの記録と同じ検出数だった。
- runnerは、どのリストの後も、ファイルを元に戻した（`git status`で、このdeltaの変更だけが残ることを確かめた）。

### 4.4 全体

| コマンド | 結果 |
|---|---|
| `pnpm test` | 629/629（mainの627件に、`property-seeds`の2件を足した。`typecheck`・`check:generated`・`check:boundaries`を含む） |
| `git diff --check` | 出力なし |

## 5. 安全上の残余リスク

- **seedを固定すると、毎回同じ入力しか試さない。** 既定のseedで見逃す欠陥は、seedを変えない限り見逃し続ける（§4.2）。Nightlyの回数を10倍にしてもseedは同じである。Nightlyでseedを変えるか（日付から作るなど）は、再現の手順と合わせて後で決める。
- `property-seeds`の検査は、ソースの文字を読むだけである。2つ目の引数が`SEED`から作られた値かどうかまでは確かめない。`seed`・`numRuns`を数字で書くことと、importのないファイルは拒否する。

## 6. 次

G1-01d: Bearerの待ちを、要求のsignalで止める（[DOC-09](DOC-09-external-review.md) §4.2）。
