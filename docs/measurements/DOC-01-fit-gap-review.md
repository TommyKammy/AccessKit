# DOC-01 | 外部アーキテクチャレビューを受けたFit & Gap再評価とPO決定

- Date: 2026-12-05
- 判定: **Conditional Go**（2026-12-05 PO承認）。現行アーキテクチャとCASLを維持し、I1を続ける。
- 対象: ブランチ`i1/01-reference-sqlite-host`（commit 7e98e6b、I1-01まで）
- 確認した資料: 凍結パック（01〜05、09、12、contracts/11）、ADR-001〜032、`docs/measurements/`、`packages/*`のソース、`scripts/check-boundaries.mjs`
- 実行した検証: `pnpm test`（252件 pass、fail 0）。Cedarは導入も計測もしていない（G0-06で行う）

## 1. 背景

AccessKitを複数の業務アプリの共通コンポーネントとして位置付けるにあたり、外部のアーキテクチャレビューが次を指摘した（AccessKitの現行コードは確認していない、構想ベースのレビュー）。

- 認可・DLP・Gatewayを1つのコンポーネントに統合すると、DLPの障害や外部OSSの変更が認可に波及する。
- CASLはReBAC、複雑な階層、SQLの行・列、RAGの検索前認可、非TypeScript環境、拒否優先と形式的検証に限界がある。CedarまたはOPAを第一候補とする。

POはこれを全面採用せず、現行実装とのFit & Gap分析を求めた。

## 2. Fit & Gap分析の要約

分類: Already Satisfied / Minor Adjustment / Architectural Change / Needs Validation / Not Applicable / Disagree。

| ID | 提言 | 現行の根拠 | 分類 | 対応 |
|---|---|---|---|---|
| R-01 | 認可とDLPの責務分離 | core・protector-json・enforcementの分離、dlpは別パッケージの予定（01 §5） | Already Satisfied | — |
| R-02 | 認可がDLP・Detectorに依存しない | `check:boundaries`でcoreは依存0、provider-caslはCASLとcoreだけ | Already Satisfied | — |
| R-03 | Data Protectionの単独利用 | `projectRead`等が`CompiledPolicy`と`AuthorizationDecision`を必須にする（ADR-025） | Architectural Change（小） | Detector・マスクはdlpで単独利用（D13）。投影は束縛を維持（D12）、ADR-035保留 |
| R-04 | 通常の認可にネットワーク等を使わない | pure coreはI/O・時刻・乱数なし（INV-19） | Already Satisfied | — |
| R-05 | 組合せはEnforcement層 | `enforceRead`・`enforceWrite`（ADR-028） | Already Satisfied | — |
| R-06 | Gatewayは任意 | G1未着手、別パッケージの予定 | Already Satisfied | — |
| R-07 | 監査配送をcoreに入れない | ADR-010、evidenceだけを返す（ADR-030） | Already Satisfied | — |
| R-08 | 共通契約の肥大化抑制 | contracts/11は凍結、差分はADR | Already Satisfied | — |
| R-09 | 未使用Providerの依存を混ぜない | `package:check`でcore-authzにCASLが入らない | Already Satisfied | — |
| R-10 | DLPの3分類 | 04章にD2/D3/D4として存在、分類名なし | Minor Adjustment | ADR-008に追記 |
| R-11 | Detector停止の局所化・必須経路のFail Closed | 04 §3、INV-16（設計）。実装はD2 | Needs Validation | ADR-008に受入条件 |
| R-12 | 検査完了前に配送しない | 確定bytesのみ（INV-10）、遅れた結果の破棄（ADR-029） | Already Satisfied | — |
| R-13 | CASLを即時に廃止しない | ADR-001 accepted | Already Satisfied | — |
| R-14 | Cedarを比較候補にする | 02 §1で「保留」、未比較 | Needs Validation | G0-06、ADR-034 |
| R-15 | Provider抽象化の限界 | `RuleMatchProvider`は照合だけ、表現できない条件は`unsupported` | Already Satisfied | 外部PDPはport外でAND合成（ADR-033） |
| R-16 | 本番Providerを1つに | CASLのみ | Already Satisfied | — |
| R-17 | 全ドメインの認可統一をしない | 01 §6、05 §5に分散 | Minor Adjustment | ADR-033 |
| R-18 | 分析基盤の出力DLPでData Plane認可を代替しない | 05 §5 | Minor Adjustment | ADR-033で禁止を明記 |
| R-19 | Onyx Gatewayの限定 | ADR-009、05 §4、I2はI1の後 | Already Satisfied | — |
| R-20a | 認証はIdPへ、OAuthサーバーは作らない | 03 §1、G1のjose adapter | Already Satisfied | — |
| R-20b | 依頼者・実行主体・AIエージェント・委譲の区別 | `principalKinds`は`human`・`service`だけ。代理実行は不許可（03 §1） | Architectural Change（延期） | ADR-036 |
| R-21 | PostgreSQLを本番の標準 | 参照ホストは`node:sqlite` | Needs Validation | I3-01、ADR-037 |
| R-22 | RLS併用時の検証 | PostgreSQLは未導入 | Not Applicable（現時点） | ADR-037の受入条件 |
| R-23 | 判定結果と業務結果の区別、outbox | ADR-010、INV-15（設計）。I1-05/07は未着手 | Already Satisfied（設計） | I1で実装 |
| R-24 | OpenTelemetryを必須にしない、記録禁止項目 | `MetricsPort`は任意、INV-14、ADR-030 | Already Satisfied | — |
| R-25 | 非目標の明記 | 01 §3.9 | Minor Adjustment | ADR-033 |
| R-26 | Review→G0補完→Authorization…の順 | A1・D1・E1は完了 | Disagree（一部） | 完了Phaseはやり直さない。G0-06はI1と並行 |
| R-27 | 14の不変条件 | 10は実装・試験済み。INV-11・12・18と一覧のComplete MediationはI1待ち | Needs Validation | I1の受入条件 |

**主な所見**

- 「責務の過密」は現行の実装には当たらない。境界はCIの依存境界検査で強制されている。
- AccessKitでのCASLの役割は、strict/1の候補ruleに対する3演算の照合だけである（G0-03 §4）。Default Deny・拒否優先・tenant境界・属性欠落のerror・fieldの和集合はcoreが持つ。レビューが挙げたCASLの限界の多くは、strict/1の範囲を意図的に絞った結果である。
- CASLの利点とされた「ORM・取得条件との連携」は、Kyselyを標準にすると実質なくなる。一覧planはAccessKit自身のplan（ADR-007）をDBへ適用する（ADR-037）。
- 最大の残リスクは認可エンジンの選択ではなく、一覧の意味論の一致（I1-02/03）、失効（I1-04）、PostgreSQLへの移行、委譲モデルである。

## 3. PO決定（2026-12-05）

| ID | 決定 | 反映先 |
|---|---|---|
| D11 | strict/1とCASL Providerを維持する。Cedar Providerの製品実装は不要 | ADR-001（Note）、ADR-034 |
| D12 | Authorization・Data Protection・Gatewayの独立性を維持する。認可に基づく許可リスト投影は、Authorization Decisionとの束縛を維持する | ADR-008、ADR-035 |
| D13 | DLPパッケージはcoreに依存せず単独で使える設計にする。Detectorと認可に依存しないマスクの単独利用を承認する。ADR-035は具体的な需要の確認まで保留 | ADR-008、ADR-035（deferred） |
| D14 | PostgreSQL・Kysely対応と既存業務ホストへの適用を優先する。Onyx CE・Presidio・NeMo等の高度な連携は最小SDKの完成条件に含めない | ADR-037、§5 |
| D15 | ADRのstatus整理とADR-033〜037の整備方針を承認する。accepted化には対応する根拠を明記する | §4 |
| D16 | G0-06はI1をブロックしない独立した検証とする。CASL・Cedarに加え参照matcherも比較する（本番採用は求めない）。Cedarを照合Providerとする場合と意味論全体を委譲する場合を区別する。成果はADR-034の採否判断とし、複数Providerの製品実装に発展させない | ADR-034 |
| D17 | I3-02ではShadow EvaluationとDual Enforcementを区別する（§5） | §5（05 §2の読み替え） |
| D18 | 任意Detectorの失敗時に未検査のまま続けてよいのは、その検査を省いても配送が許可される経路だけ。必須検査の失敗を任意検査へ格下げしない | ADR-008 |

## 4. ADRの変更

**accepted化（D15）。** 各ADRのStatusに根拠を書き、元のstatusを「経緯」に残した。

| ADR | 根拠（要約） |
|---|---|
| 002 | `check:boundaries`による依存境界のCI強制、`package:check`でcore-authzにCASLが入らない |
| 003 | A1-03の全組合せ試験、A1-04の`casl-semantics`、A1-06のproperty試験（mandatory denyを足してもallow・fieldが増えない）、E1-04 |
| 005 | D1-01〜D1-03の実装、E1-04 Gate（未許可field漏えい0、未検査データ配送0） |
| 011 | A1-06の`package:check`をCIで毎PR実行、厳密pin |
| 023・024 | I0-01の試験、023はE1-04 Gateでも確認 |
| 025〜027 | D1-01〜D1-03の単体・性質試験等、E1-04 Gate |
| 028〜030 | E1-01〜E1-03の単体・性質・モデル試験と欠陥注入、E1-04 Gate |
| 031 | E1-04の統合の負の試験とbenchをCIで毎PR実行、欠陥注入で検出を確認 |

proposedのまま: 004（ADR-021で配置を変更。一括の見直しは別途）、006・007・010（I1で検証）、008（D2）、009（I2）、032（I1-01。PR #18はレビュー指摘の修正後にマージ済み、採否はPO）。

**追記:** ADR-001（D11のNote）、ADR-007（一覧の意味論一致の受入条件）、ADR-008（DLPの3分類、dlpの依存、任意・必須検査の規則）、ADR-016（失効の有効時点とTOCTOU）。

**新規:** ADR-033（accepted: 認可の範囲と非目標）、ADR-034（proposed: Cedar比較）、ADR-035（deferred: 判定に束縛しない投影）、ADR-036（deferred: 操作主体と委譲）、ADR-037（draft: PostgreSQL・Kysely adapterとRLS）。

## 5. Issueの追加・変更（候補。backlogは凍結パックのため本書で管理する）

| Issue | 種別 | 依存 | 受入条件の要点 | 優先 |
|---|---|---|---|---|
| I1-02・I1-03 | 変更 | — | ADR-007の追加条件（実DBの取得結果で単体と一覧の一致、NULL・属性欠落・mandatory deny・COUNT・ページング・cursor・未対応条件）。planはDBに依存しない値 | P0 |
| I1-04 | 変更 | — | ADR-016の追加条件（失効の有効時点、transaction内の再確認、失効commit後の更新は必ず拒否） | P0 |
| G0-06 | 新規 | なし（I1と並行） | ADR-034のTrack 1〜5。成果はADR-034の採否 | P1 |
| I3-01 | 新規 | I1-08 | ADR-037の受入条件（実PostgreSQLでの一致、TOCTOU、RLS併用） | P0 |
| I3-02 | 新規 | I3-01 | 下記のShadow Evaluation → Dual Enforcement | P0 |
| D2-01 | 変更 | — | `@accesskit/dlp`はcoreに依存しない。認可に依存しないマスクを含む | P1 |
| D2-03 | 変更 | — | 任意・必須・不要の3経路で停止を注入。必須検査を任意へ格下げしない（D18） | P1 |

**I3-02 既存業務ホストへの適用（D17）。** 05 §2は「shadow比較ではAND合成」としているが、次の2段階に読み替える。I3-02の着手時にADRとして起案する。

1. **Shadow Evaluation:** 既存業務ホストの認可結果を変更しない。AccessKitを並行して評価し、判定の差異（allow/deny/error、field集合）を、原文・属性値を含まない形で記録するだけにする。
2. **Dual Enforcement:** 差異を分析して解消・説明した後に、両者がallowのときだけallowとするAND合成へ進む。どちらかがdeny・errorなら拒否し、ORしない。
3. 正式な移行（既存の認可を外す）の可否は、Dual Enforcementの結果を見てPOが判断する。

**優先順位:** I1（P0、続行）→ I3-01 → I3-02。G0-06とDOC-01（本書）はI1と並行。G1・D2の後にI2。D3・D4・U1は個別承認。

## 6. 未実施・残余リスク

- Cedarの意味論と性能は文献ベースの分析で、計測していない（G0-06）。
- Fit & Gapの「Already Satisfied」は、設計と現行の試験に基づく判断である。試験の成功を一般的なセキュリティ保証とはみなさない。
- 一覧・失効・outbox・PAPの版管理（INV-11・12・15・18）はI1で未実装。

## 7. 依存差分

なし（文書だけの変更）。
