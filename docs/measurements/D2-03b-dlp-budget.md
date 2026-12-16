# D2-03b | DLPの予算と締切（1/16/64 KiBでの計測、一覧の費用、listenerの解放）

- 実施日: 2026-12-17 JST
- ブランチ: `d2/03b-dlp-budget`（main `95d7e13`の上）
- 位置付け: D2-03を3つに分けた2つ目。D2-03a（L05、[記録](D2-03a-dlp-eval.md)）の次で、D2-03c（3経路への停止の注入と、D2のGateの報告）の前
- 受入: L04（入力・Detectorの予算: 時間・件数・bytesの上限、listenerの解放）。08 §2「DLP: 1/16/64 KiB日本語・英語text、Detector別p50/p95/p99・検出精度・timeout率。具体値はD2採用試験で固定」
- 関係: ADR-008、ADR-049、ADR-050、ADR-051、ADR-052、ADR-053、04 §3、04 §5、08 §2、INV-16、S12
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、libphonenumber-js 1.13.17、@secretlint/core 14.1.0

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `scripts/bench-dlp.mjs`（新規）、`package.json` | `pnpm run bench:dlp [--json <file>] [--raw <file>]`。3回の独立したchild processで計測し、予算を検査する（§2） |
| `.github/workflows/ci.yml` | `pnpm run bench`の後に`pnpm run bench:dlp`の段を足した |
| `test/dlp/deadline.test.mjs`（新規、3件） | 実際の`AbortSignal`での締切とlistener（§4） |
| `docs/measurements/D2-03b-dlp-bench.json`（新規） | 3回分の要約（§3の数値の元）。生のsampleは大きいので置いていない（`--raw`で出せる） |
| `scripts/faults/D2-03b.mjs`（新規）、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（5件、§5）と、一覧のIDの登録 |
| ADR-008・ADR-049、`docs/adr/README.md` | 証拠の欄（statusは変えていない） |

製品パッケージ（`packages/`）と参照ホストのコードは変えていない。

## 2. 計測の方法（`scripts/bench-dlp.mjs`）

親が`node --expose-gc`のchildを3回、順に起動する。各childは、warm-up（200回）の後に計測する。

| 場面 | 内容 | 回数 |
|---|---|---|
| `detect.<Detector>.<ja\|en>.<1\|16\|64>KiB` | 定型Detector（メール、電話、Secretlint）を1つずつ、その大きさ以下の日本語・英語の本文に当てる。1 KiBごとにメールと電話を1つずつ含む（合成の値） | 1000 |
| `scan.<ja\|en>.<1\|16\|64>KiB` | 参照ホストのoutput profile（`ticket-output`: 3つのDetector、すべて必須）のscanner。scanごとに5秒の締切（`AbortSignal.timeout`、参照ホストの要求の締切と同じ）。結果はすべて`redact`でなければならず、締切に当たったDetectorを数える（timeout率） | 1000 |
| `list.page.typical` | 一覧の1ページ: 100行 × 文字列field 4つ。参照ホストと同じく、fieldごとにscanする（D2-02c）。fieldは128 B。400回のscanを1つの5秒の締切の下で行い、終わった後に要求のsignalにabortのlistenerが残っていないことを確かめる | 1000 |
| `list.page.max` | 同じく、fieldは約2.5 KiBで、ページ全体で約1 MiB（ページの本文の上限、04 §5） | 200 |
| `list.page.redacted` | 1ページで走査の最も多いページ（§3の注）。100行のそれぞれが、16 KiBの文字列field 4つ（行で64 KiB、1回のDLPの予算いっぱい）を持つ。fieldは128 Bの行を128行並べ、各行に長いメールアドレスを1つ置く（合成の値）。行ごとのfindingは512（予算いっぱい）。伏せ字にした後のfieldはページで1 MiB未満になることを、計測の前に確かめる | 200 |
| `adversarial.<Detector>` | 64 KiBの病的な本文13種（`@`の連続、数字・電話の連続、key prefixの連続、PEMの見出しの連続、認証情報つきのURLの連続など）。Detectorごとに最も遅い値 | 13種 × 20 |
| memory | 64 KiBのscanを1000回 × 2巡、必須のDetectorが答えないscanを1000回 × 2巡（締切1 ms、すべて`timeout`でblock、どのsignalにもlistenerが残らない）。2巡目のheapの増加 | 2000 + 2000 |

予算（`BUDGETS`、各回に適用）:

| 対象 | 予算 | 根拠 |
|---|---|---|
| Detectorごとの64 KiBのp99 | 20 ms | 締切（2秒）の1%。手元の値（最大0.77 ms）の約25倍で、CIの機械の差を見込む |
| scanner（3つのDetector）の64 KiBのp99 | 50 ms | 全体の締切（5秒）の1%。手元の値（最大1.26 ms）の約40倍 |
| 一覧の最大のページ（約1 MiB、400回のscan）のp99 | 500 ms | 全体の締切（5秒）の10%。手元の値（最大15.2 ms）の約30倍 |
| 走査の最も多いページ（6.25 MiB、400回のscan）のp99 | 1500 ms | 全体の締切（5秒）の30%。手元の値（最大115.8 ms）の約13倍 |
| 病的な64 KiBの最大 | 200 ms | Detectorごとの締切（2秒、04 §5）の10%。手元の値（最大18.4 ms）の約10倍 |
| 2巡目のheapの増加 | 1 MiB未満 | `bench.mjs`と同じ |
| timeout・listenerの残り・想定外の結果・未処理のrejection | 0 | L04、INV-16 |

## 3. 結果（`D2-03b-dlp-bench.json`、3回）

数値はms。3回の値を`/`で並べた。

### Detectorごと（p99）

| Detector | ja 1 KiB | ja 16 KiB | ja 64 KiB | en 1 KiB | en 16 KiB | en 64 KiB |
|---|---|---|---|---|---|---|
| email | 0.004/0.004/0.003 | 0.018/0.017/0.018 | 0.056/0.060/0.058 | 0.002/0.002/0.003 | 0.041/0.035/0.040 | 0.148/0.143/0.152 |
| phone | 0.024/0.020/0.018 | 0.171/0.163/0.163 | 0.436/0.440/0.429 | 0.014/0.013/0.016 | 0.212/0.203/0.221 | 0.760/0.774/0.750 |
| secretlint | 0.011/0.010/0.010 | 0.015/0.016/0.016 | 0.047/0.052/0.051 | 0.004/0.004/0.004 | 0.034/0.036/0.037 | 0.129/0.139/0.134 |

64 KiBのp50: email 0.037〜0.042（ja）・0.113〜0.114（en）、phone 0.314〜0.315（ja）・0.578〜0.584（en）、secretlint 0.034〜0.038（ja）・0.099〜0.112（en）。

### scanner（ticket-output、3つの必須Detector）

| 本文 | p50 | p95 | p99 | max |
|---|---|---|---|---|
| ja 1 KiB | 0.017〜0.018 | 0.025〜0.026 | 0.034〜0.046 | 0.17〜0.23 |
| ja 16 KiB | 0.131〜0.139 | 0.158〜0.165 | 0.214〜0.227 | 0.29〜0.32 |
| ja 64 KiB | 0.486〜0.519 | 0.589〜0.618 | 0.653〜0.717 | 1.23〜1.35 |
| en 1 KiB | 0.022〜0.025 | 0.027〜0.030 | 0.032〜0.050 | 0.18〜0.33 |
| en 16 KiB | 0.237〜0.243 | 0.279〜0.291 | 0.338〜0.368 | 0.45〜0.57 |
| en 64 KiB | 0.918〜0.956 | 1.091〜1.137 | 1.155〜1.262 | 1.32〜1.91 |

- **timeout率:** 0（3回 × 6本文 × 1000回で、締切に当たったDetectorは0、`redact`以外の結果は0）。

### 一覧の1ページ（100行 × 4 field、400回のscan）

| ページ | 走査した文字列field | 伏せ字の後 | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|
| typical | 51,200 B | — | 1.84〜1.92 | 2.13〜2.19 | 2.23〜2.28 | 3.7〜4.9 |
| max | 1,040,000 B | — | 13.4〜13.7 | 14.77〜14.89 | 15.01〜15.22 | 15.2〜17.3 |
| redacted | 6,553,600 B | 947,200 B | 105.8〜107.7 | 108.15〜113.36 | 109.19〜115.75 | 110.4〜116.5 |

- ページの後、要求のsignalに残ったabortのlistenerは0（3つのページとも）。
- **ページの本文の上限は走査量の上限ではない。** 参照ホストの一覧は、行を読んで（DLPを含む）から、その行の応答のbytesをページの上限（1 MiB）と比べる（`examples/reference-host/src/host.mjs`の一覧のloop）。伏せ字は応答を縮めるので、上限が縛るのは伏せ字の後の大きさで、走査した本文の大きさではない。行ごとのDLPの予算（64 KiB、finding 512）はページ全体で共有しない（D2-02c）。だから1ページの走査量の上限は、100行 × 64 KiB = 6.25 MiBである。
- `redacted`はこの上限のページである。各行は1回のDLPの予算いっぱい（64 KiB、finding 512）を使い、伏せ字の後の文字列fieldは947,200 B（1 MiB未満）なので、ページの上限に当たらずに配送される。
- D2-02cの記録で未計測とした「一覧の走査の費用」は、本文が上限いっぱいのページで約15 ms、走査が最も多いページで約0.12秒である。どちらも全体の締切（5秒）より十分小さい。
- この節は、PR #64のreview（Codex）の指摘を受けて直した。はじめは「ページあたりの走査量はページの本文の上限で決まる」と書き、`redacted`の場面がなかった。

### 病的な64 KiB（最大）

| Detector | 最も遅い本文 | max（3回） |
|---|---|---|
| email | `a@`の連続 | 0.85/0.72/0.82 |
| phone | 電話番号の連続（findingは512を超え、scannerはblockする） | 15.1/15.3/15.4 |
| secretlint | 認証情報つきのURLの連続 | 18.4/18.1/18.3 |

D2-02bの記録の最悪値（約15 ms）と同じ程度で、締切（2秒）の1%前後である。

### memoryとlistener

| 場面 | 2巡目のheapの増加（3回） |
|---|---|
| 64 KiBのscan × 1000 | 88,416 / 87,408 / 86,616 B |
| 答えないDetector × 1000（締切1 ms） | -1,912 / -1,048 / -1,912 B |

- 答えないDetectorのscan 2000回（× 3回）は、すべて`timeout`でblockし、どのsignalにもlistenerは残らなかった。

**計測で分かったこと（`AbortSignal.timeout`の寿命）:**

- はじめはscanごとに`AbortSignal.timeout(5000)`を作っていた。このとき、1000回ごとにheapが約0.7 MB増え続けた。
- 次の4通りを比べた（手元のスクリプトで、残していない）。
  - 1つのsignal、scanごとの`AbortController`: 増えない。
  - scanごとの`AbortSignal.timeout(5000)`: 増え続ける。
  - 同じく、5.5秒待ってから測る: 解放される。
  - Detectorだけを1000回: 増えない。
- 増えていたのは、scannerではなく、まだ発火していない締切（1つ約0.7 KB）だった。`AbortSignal.timeout`は、scanが終わっても、発火するまで生きている。
- memoryの場面は、参照ホスト（E1-02）と同じく、要求の終わりにtimerを消す締切で測るように直した。
- `AbortSignal.timeout`のtimerはprocessを生かさない。答えないDetectorを待つ間に、ほかに何もないとprocessが終わる（childがexit 13で終わった）。childは計測の間、空のintervalでprocessを生かす。serverを持つホストでは起きない。

## 4. 締切をどこが持つか（04 §5「外部Detector deadline 2秒、全体5秒」）

| 締切 | 持つところ | 根拠 |
|---|---|---|
| 全体5秒 | ホストの要求のsignal（参照ホストの`deadlineMs`、既定5000）。enforcementがscannerに渡す | ADR-049・ADR-050（パッケージはtimerを持たない）。D2-01b・D2-02cで実装済み |
| Detectorごと2秒 | **I/Oを待つadapter**（D3のPresidioなど外部Detector）。自分の締切を持ち、超えたら`timeout`を返す。`@accesskit/audit-kysely`の送信の締切と同じ形（`AbortSignal.any([signal, AbortSignal.timeout(…)])`、check-boundariesの`deadlineIn`で許す） | 下記 |

定型Detector（メール・電話・Secretlint）には、Detectorごとの締切を置かない。理由は次のとおり。

- 同じthreadで計算するので、timerでは途中で止められない。止めるにはworkerが要る（ADR-052の代替案。起動と本文の受渡しの費用がかかる）。
- 計測した最悪の値は約20 msで、2秒の1%前後である（§3）。
- 全体の締切が過ぎれば、scannerは次のDetectorを始めず、遅れた答えを捨てる（D2-01、`deadline.test.mjs`）。

これはADR-049の代替案「パッケージ内にDetectorごとのtimerを持つ」（採らない）と同じ向きである。ADR-049は証拠の欄に、ADR-008は未実施の欄の代わりに、この結果を書いた。外部Detectorのadapterの締切は、D3でadapterを作るときの契約になる。

## 5. 試験と欠陥注入

### `test/dlp/deadline.test.mjs`（3件）

| 試験 | 確かめること |
|---|---|
| 答えない必須Detector | 実際の`AbortSignal.timeout(50)`で、締切にblock（`DETECTOR_FAILED`、`['ok', 'timeout']`）。本文を返さない。45 ms以上1秒未満で返る。signalにlistenerが残らない |
| 答えない任意Detector | 締切にskipし、必須Detectorのredactは配送する（`mail [REDACTED]`）。listenerが残らない |
| 1つの要求のsignalで400回のscan | 毎回`redact`で、各scanの後にlistenerが0 |

締切を無視する欠陥で試験が止まらないように、scanは`within(p, 2000)`（2秒で失敗にする）で待つ。

### 欠陥注入（`scripts/faults/D2-03b.mjs`、5件）

試験の段は`deadline.test.mjs`だけにした（scannerの単体試験を含めない）。

```
node scripts/fault-injection.mjs D2-03b --allow-dirty --json <file>
```

| # | 欠陥（`packages/dlp/src/scan.ts`） | 結果 |
|---|---|---|
| 1 | 答えたDetectorのlistenerを外さない | 検出（1件fail） |
| 2 | abortのlistenerを一度きりにしない（中断の後に残る） | 検出（2件fail） |
| 3 | 中断を待たない（止まったDetectorを待ち続ける） | 検出（2件fail、`within`で） |
| 4 | 締切を取消しとして扱う（blockでなく`aborted`） | 検出（2件fail） |
| 5 | 任意Detectorの締切もblockにする | 検出（1件fail） |

baselineはpass。5件中5件を検出し、等価な変異は0だった。実行後、ソースは元に戻った。

## 6. 検証コマンドと結果

| コマンド | 結果 |
|---|---|
| `pnpm test` | 554件中554件pass、boundaries ok |
| `pnpm run bench:dlp --json docs/measurements/D2-03b-dlp-bench.json` | exit 0（`bench:dlp: ok`）、3回、§3 |
| `node scripts/fault-injection.mjs D2-03b --allow-dirty --json <file>` | 5/5検出、baseline pass |
| `pnpm run eval:dlp` | exit 0（D2-03aのGate、変化なし） |
| `pnpm audit` | 既知の脆弱性なし |
| MANIFEST（`docs/plan/v0.1/MANIFEST.sha256`） | 29件OK |

依存差分: なし（`package.json`はscriptの追加だけ）。

## 7. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | 必須・任意・不要の3経路への停止の注入（ADR-008: Detectorを要しない操作はDetectorの停止の影響を受けない）。参照ホストのrouteで。D2のGateの報告（L01〜L05の経路ごとのまとめ）と、ADR-008・049〜053の採否の材料 | D2-03c |
| 2 | 外部Detectorのadapterの締切（Detectorごと2秒）を契約に書く（§4） | D3 |
| 3 | 日本語の文字のすぐ後のtokenの見落とし（D2-03a §7 #3） | PO判断 |

## 8. 安全上の残余リスク

- **計測は手元の機械1台:** CIの機械では遅くなる。予算は手元の値の10〜40倍に置いたが、CIでの値はまだ見ていない（このPRのCIが初めての計測になる）。
- **定型Detectorは止められない:** 締切を過ぎても、走っている定型Detectorの計算は終わるまで続く（結果は捨てる）。最悪の値は約20 msなので、締切を超える時間は小さい。ただし、規則や版が変われば測り直す（Detectorの版を変えるとき）。
- **一覧の走査量はページの上限では決まらない:** 行ごとのDLPの予算はページで共有せず、ページの上限は伏せ字の後の応答だけを縛る。1ページの走査量の上限は100行 × 64 KiB = 6.25 MiBで、§3で約0.12秒だった。行数の上限（100）か行ごとの予算を変えるときは、この場面を測り直す。ページ全体で予算を共有するかは、この計測では決めていない（必要になれば別のdeltaで）。
- **`AbortSignal.timeout`の寿命:** 要求ごとに`AbortSignal.timeout`で締切を作るホストは、発火するまで1つ約0.7 KBを保つ。要求の終わりにtimerを消す形（参照ホスト）を勧める。
