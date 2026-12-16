# ADR-008 | 外部Detectorは非同期portと明示budgetで扱う

- Status: proposed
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

## Alternatives

同期組込み、無制限retry。

## Security invariants

INV-16

## Verification evidence

D2で検証。

- D2-01（[記録](../measurements/D2-01-detector-port.md)、ADR-049）: Detectorは非同期のport。締切と取消しはホストのsignalが持ち（パッケージはtimerを持たない）、締切は`timeout`、取消しは`aborted`。中断の後に届いた結果は捨てる。重いNLPは必須依存にしていない（Secretlintは別パッケージ、ADR-052）。
- **未実施（D2-03）:** 「明示budget」のうち、Detectorごとの既定の締切（2秒、全体5秒）、1/16/64 KiBでのp50/p95/p99、listenerの解放（L04）。D2-01・D2-02b・D2-02cの記録の引継ぎで、D2-03に回した。
- DOC-02（[記録](../measurements/DOC-02-adr-review.md)）で、上の状態をここにまとめた。

## Rollback

—
