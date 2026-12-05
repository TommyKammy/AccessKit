# ADR-034 | Cedar比較と認可エンジンの再評価条件

- Status: proposed（DOC-01、2026-12-05。G0-06の結果で採否をPOが決める）
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-001（CASL Provider）、ADR-017（CASLの責務と参照matcher）、ADR-033（認可の範囲）、02 §1（Cedarは「保留」）

## Context

外部レビューはCASLに代えてCedarを第一候補とする案を示した。AccessKitではCASLの役割は、strict/1の候補ruleに対する平坦なscalarへの`eq`/`in`/`eqPrincipalId`の照合に限られる（G0-03 §4、ADR-017）。Default Deny、mandatory denyの優先、tenant境界、属性欠落のerror、fieldの和集合はcoreが持つ。CedarにはforbidやSchema検証・ポリシー解析の強みがある一方、評価errorとなったポリシーを判定から外す意味論（Skip on Error）がある。

Cedarの使い方には2通りあり、得失が大きく違う。

| 方式 | 内容 | 主な得失 |
|---|---|---|
| (A) 照合Provider | strict/1を維持し、Cedarを`RuleMatchProvider`の照合役にする | 意味論はcoreのまま。Cedarの強み（forbid・解析）をほぼ使わず、依存と配布サイズの費用を負う |
| (B) 意味論の委譲 | ポリシー言語・評価をCedarに委譲する（strict/2相当） | 表現力・解析を得る。policy schema・compile・authorize・planAccessの作り直しになり、一覧planとの意味論の一致が難しくなる |

## Decision（G0-06の計画。採否はG0-06の後）

G0-06として、I1をブロックしない独立したPoCを行う。

- 置き場所は`poc/g0/cedar/`（AGENTS.mdのとおりG0の試作は`poc/g0/`の下。既存のG0-03・G0-04のコードは変えず、別のpnpm rootにする。製品から参照しない）。依存はADR-019に従う（14日待機、`--ignore-scripts`、厳密pin、SBOM）。期間はPOが決める。
- 比較対象は **CASL provider・Cedar（方式A）・参照matcher（`test/support/reference-provider.mjs`）** の3つ。方式Bは、同じfixtureの一部をCedarの言語で書いて、得られる能力と作り直しの範囲を評価する（実装はしない）。
- 参照matcherの比較は判断材料のためであり、本番採用を前提にしない。

| Track | 内容 | 合格条件・記録 |
|---|---|---|
| 1. 同じ契約での照合 | strict/1のpolicyをCedarのschemaとpolicyへ変換（grant→permit、mandatory deny→forbid）。F01〜F32と生成入力（既定20,000件）を参照matcherと照合 | 差分0 |
| 2. 失敗時の挙動 | 属性欠落、型違反、forbidの評価errorとpermitの成立が重なる場合を注入。Schema検証でcompile時に検出できるかも確認 | どの場合もallowにならない（`diagnostics.errors`が1件でもあればerror） |
| 3. 実測 | hot p95（32 rules）、compile 256 rules、cold start（WASMのインスタンス化を含む）、heap、bundleのgzip、依存数・license、実装量（行数） | 3者を同じ条件で記録。08 §2の予算（authz構成60 KiB gzip等）と比べる |
| 4. 方式Bの評価 | 階層的な認可1件をCedarで書き、strict/1を拡張する場合と比べる。planAccessを導出できるかを評価 | 記録（合否なし） |
| 5. 保守性 | APIの安定性、版の更新頻度、保守体制、ADR-019への適合 | 記録 |

**採否の規則（案）:** Track 4で「strict/1の拡張では安全に満たせない必要な能力」が見つかり、かつTrack 1〜3を満たす場合にだけ、方式Bへの移行をADRで提案する。それ以外はCASLを継続し、次の再評価条件を記録する。

**再評価の条件（案）:** 階層的なgroup・親子関係による継承が必要になる、scalar以外のcontext条件が必要になる、ポリシーの形式的な保証が要件になる、TypeScript以外の利用者が同じポリシーを評価する、CASLの保守が止まる・重大なadvisoryが修正されない。

PoCの成果は採否の判断だけに使い、複数Providerの製品実装へ発展させない（ADR-033）。

## Alternatives

- 比較せずCASLを続ける: 外部レビューへの根拠が残らない。却下。
- Cedarへ即時に移行する: 現行の意味論・一覧planとの関係を検証せずにcoreを作り直すことになる。却下。

## Security invariants

INV-01、INV-03、INV-05、INV-19

## Compatibility

PoCは製品パッケージと契約を変えない。

## Verification evidence

G0-06の記録（`docs/measurements/G0-06-*.md`、未実施）。

## Rollback

—（PoCは隔離されている）
