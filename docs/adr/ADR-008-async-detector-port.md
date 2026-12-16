# ADR-008 | 外部Detectorは非同期portと明示budgetで扱う

- Status: accepted（DOC-06、2026-12-17 PO決定。条件付き: Detectorごとの締切は、D3で外部Detectorのadapterの契約にする。下の「任意検査と必須検査」）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 出典: docs/plan/v0.1/docs/02_OSS_Selection_and_ADR.md §3

## Context

重いNLPを必須依存にしない（04 §3）。

## Decision

DetectorPortはasync、deadline・件数・bytes上限付き。error/timeout/unsupportedは必須検査でblock。

## 追記（DOC-01、2026-12-05 PO決定）

### 処理特性による分類

| 分類 | 主な処理 | 実行形態 | Phase |
|---|---|---|---|
| Deterministic Protection | 固定マスク・remove・block、定型情報の検査（秘密情報・電話・メール等） | 組込み・同期 | D1（済）、D2 |
| Advanced Detection | 日本語PII、固有表現認識 | 任意の外部Detector（async port） | D3 |
| AI Guardrails | LLMによる意味的分類、生成回答の検査 | AI専用の任意パイプライン | D4 |

認可に基づく許可リスト投影は、この分類に入れない。投影はfield認可の強制（INV-08、INV-09）で、Authorization Decisionとの束縛を維持する（ADR-025）。

### パッケージの依存

- `@accesskit/dlp`（D2）はcoreに依存しない。Detector port、結果の統合、budget、認可に依存しないマスクを、既存の認可基盤を持つホストが単独で使えるようにする。
- 外部Detectorのadapter（Secretlint、Presidio等）は別entry・別パッケージにし、dlpの配布物に混ぜない。

### 任意検査と必須検査

- 任意Detectorの失敗時に未検査のまま処理を続けてよいのは、その検査を省いても配送が許可される経路（明示したprofile）だけとし、そのことを証跡と指標に残す。
- 必須検査の失敗（error・timeout・unsupported）を任意検査へ格下げしない。格下げする設定・実行時の分岐を持たない。
- Detectorを必要としない操作は、Detectorの停止の影響を受けない。D2-03で、任意・必須・不要の3経路それぞれについて停止を注入して確かめる。
- （2026-12-17 PO決定の条件）任意Detectorの失敗時に処理を続けられるのは、そのDetectorが答える場合だけである（D2-03c §3）。答えない任意Detectorは、要求の締切（全体5秒）まで要求を止め、その後は何も配送しない。答えない場合も任意経路を続けるため、I/Oを待つ外部Detectorのadapterは、要求の締切より短い自分の締切（既定2秒）を持ち、超えたら`timeout`を返す。これをD3でadapterの契約にし、答えないadapterで任意経路が続くことを試験で確かめる。

## Alternatives

同期組込み、無制限retry。

## Security invariants

INV-16

## Verification evidence

D2で検証。

- D2-01（[記録](../measurements/D2-01-detector-port.md)、ADR-049）: Detectorは非同期のport。締切と取消しはホストのsignalが持ち（パッケージはtimerを持たない）、締切は`timeout`、取消しは`aborted`。中断の後に届いた結果は捨てる。重いNLPは必須依存にしていない（Secretlintは別パッケージ、ADR-052）。
- D2-03b（[記録](../measurements/D2-03b-dlp-budget.md)）: 「明示budget」の計測（L04）。
  - 1/16/64 KiBの日本語・英語で、Detectorごとの64 KiBのp99は0.8 ms以下、scanner（3つの必須Detector）は1.3 ms以下だった。一覧の最大のページ（約1 MiB、400回のscan）は約15 ms、走査の最も多いページ（100行 × 64 KiB = 6.25 MiB、伏せ字の後は1 MiB未満）は約0.12秒、病的な64 KiBの最大は約20 msだった。
  - 締切に当たったDetectorは0だった。答えないDetectorは締切でblock（必須）またはskip（任意）になり、abortのlistenerは残らなかった。
  - 予算を`pnpm run bench:dlp`に固定し、CIで回す。
  - 全体5秒はホストの要求のsignalが持つ。Detectorごと2秒は、I/Oを待つ外部Detectorのadapterが持つ（D3）。定型Detectorには置かない（同じthreadの計算はtimerで止められず、最悪の値は締切の1%前後）。
- D2-03c（[記録](../measurements/D2-03c-dlp-stop-gate.md)）: 3経路への停止の注入。参照ホストのrouteで、Detectorの7通りの停止（error、timeout、unsupported、同期の例外、reject、形の違う答え、答えない）を注入した。
  - 必須: どのDetectorのどの停止でも、読取り・一覧・更新は503で、何も配送・commitしない。
  - 任意（`phone`を任意にした明示のprofile）: 答える停止では配送が続き、skipが証跡（`skipped`）と指標に残る。同じ停止で、`phone`を必須とする入力profileの更新は503。答えない任意Detectorは、要求の締切まで待って503になる（Detectorごとの締切はD3のadapterが持つ）。
  - 不要: DLPのない型（Project）のrouteと、DLPの前に終わるTicketの要求は、すべてのDetectorを止めても健全なホストと同じ答えで、Detectorを呼ばない。答えないDetectorを待つ要求があっても止まらない。
  - 欠陥注入8件をすべて検出。D2のGate（L01〜L05の経路ごとのまとめ）と採否の材料は記録の§4・§5。
- DOC-02（[記録](../measurements/DOC-02-adr-review.md)）で、上の状態をここにまとめた。

## Rollback

—
