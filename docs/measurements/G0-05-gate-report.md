# G0-05 | G0判定レポート

- 作成日: 2026-12-03 JST
- ブランチ: `g0/foundation`（PR #1でmainへ取込み済み）。PO決定の記録は `g0/05-decisions`
- 判定案: Conditional Go（下記「POの判断事項」の確定を条件にA1へ進む）
- **判定: Go**（2026-12-03 PO決定。D1〜D9を確定。§3.1）

## 1. G0成果物（AGENTS.md「最初の成果物」との対応）

| # | 成果物 | 場所 | 状態 |
|---|---|---|---|
| 1 | 環境のバージョン表、空き容量、architecture、リポジトリHEAD | [G0-01-environment.md](G0-01-environment.md) | 完了 |
| 2 | CASL公開APIのPoC、fixture照合、実行できない条件の明示 | [G0-03-casl-poc.md](G0-03-casl-poc.md)、`poc/g0/` | 完了（Casbin比較とquery連携は未実施と明記） |
| 3 | 依存・license・保守・脆弱性の記録、SBOM、Ajv/redactの採否根拠 | [G0-02-dependencies.md](G0-02-dependencies.md)、[G0-02-sbom-poc.cdx.json](G0-02-sbom-poc.cdx.json)、[G0-04](G0-04-validators-redact-bundle.md) | 完了（Retracedの保守状況は残課題） |
| 4 | ADR、最小ディレクトリ、試験・ベンチ計画、バックログ差分、A1最初のIssue | [docs/adr/](../adr/README.md)、本書 §4〜§6 | 完了（ADRはPO判断待ち） |
| 5 | Go/Conditional Go/No-Go | 本書 §2、§3.1 | Go（PO決定済み） |

## 2. Gate条件（02 §2、08 §4）の評価

| 条件 | 結果 | 証跡 |
|---|---|---|
| fixture期待値の全件一致 | 満たす（F01〜F32、P01〜P16、CASL・参照の両provider） | G0-03 §2 |
| 未対応機能をerrorにできる | 満たす（provider障害5種、不正request 7種、未登録入力） | `poc/g0/test/fixtures.test.mjs` |
| 公開APIで実現 | 満たす（CASL: createMongoAbility/subject/can。内部import・patchなし） | `poc/g0/src/provider-casl.mjs` |
| 重大な未修正advisoryなし | 満たす（`pnpm audit` 0件。CASLのcriticalは6.7.4以下で対象外） | G0-02 §2 |
| lockfile・license・依存一覧・再現手順 | 満たす（`poc/g0/pnpm-lock.yaml`、SBOM、各記録の実行コマンド） | G0-02 |
| CASL責務評価の記録 | 満たす（採否はPO判断） | G0-03 §4 |
| ADR-012〜018の採否 | 満たす（2026-12-03 PO決定。016はI1-04の実測で最終確定） | §3.1、[docs/adr/](../adr/README.md) |
| mandatory invariantの不成立 | なし | G0-03 §2（性質試験） |

性能・サイズの暫定目標（08 §2）は全て余裕を持って満たした（core 2.5 KiB、AuthZ 16.4 KiB gzip、hot p95 14〜33µs、compile 256 rules 約1.5ms。PR #1レビュー対応後の再計測）。

## 3. POの判断事項（A1着手の条件）

| # | 判断事項 | 推奨 | 根拠 |
|---|---|---|---|
| D1 | CASLの扱い（ADR-001/017） | (a) 採用継続（Provider portと参照matcherの差分試験をCIで維持） | 意味論適合・性能十分。将来のクエリ生成の選択肢を残せる。費用（依存5、Apache-2.0の推移的依存、単一保守者）は記録済み |
| D2 | ADR-012〜016の採否 | Accepted（016はI1-04の実測後に最終確定） | G0-03で契約として実装・検証済み |
| D3 | ADR-018（運用指標） | Accepted | E1で実装 |
| D4 | ADR-019（14日待機・scriptなし） | Accepted | G0-02で運用済み |
| D5 | ADR-020（`node:test`） | Accepted | dev依存とadvisory面の削減 |
| D6 | Nodeの版 | Node 26 LTSに固定（`engines: >=26`）。Node 24の互換試験はしない | ローカルに26 LTSのみ。新規プロジェクト |
| D7 | TypeScriptの版 | A1-01で7.0.2と6.0.3を試し、project referencesと`.d.ts`出力が問題ない方を固定 | 7.xはネイティブ実装へ移行した直後 |
| D8 | @pinojs/redact | 導入延期（D1-02は固定文字列マスク） | G0-04 §2 |
| D9 | 各ADRのOwner、G0以降の役割の実体（09 §1） | POが記入 | |
| D10 | publicリポジトリへのpush可否と範囲 | 社内システム名・社内プロジェクト名・開発機の構成は公開版から削除済み。push前にPOが最終確認 | docs/plan/v0.1/README.md 変更履歴 |

### 3.1 PO決定（2026-12-03）

POは推奨案どおり決定した。

| # | 決定 | 反映先 |
|---|---|---|
| D1 | (a) CASL採用継続。Provider portと参照matcherの差分試験をCIで維持 | ADR-001・ADR-017をaccepted |
| D2 | ADR-012〜016をaccepted。016はI1-04の実測で最終確定し、結果により改訂 | 各ADR |
| D3 | ADR-018をaccepted | ADR-018 |
| D4 | ADR-019をaccepted | ADR-019 |
| D5 | ADR-020をaccepted | ADR-020 |
| D6 | Node 26 LTSに固定（`engines: >=26`）。Node 24の互換試験はしない | A1-01のルート`package.json` |
| D7 | A1-01でTypeScript 7.0.2と6.0.3を試し、project referencesと`.d.ts`出力が問題ない方を固定 | A1-01の記録 |
| D8 | @pinojs/redactは導入延期。D1-02は許可リスト投影＋固定文字列マスク | ADR-005に注記 |
| D9 | 全ADRのOwnerと09 §1の役割は当面PO。体制ができたら見直す | 全ADRのOwner |
| D10 | publicリポジトリへのpushはPOの指示で実施済み（PR #1） | — |

ADR-002〜011（パック由来）の状態は変えていない（各Phaseの検証時に判断）。

## 4. 最小ディレクトリ（A1-01で作成）

```text
AccessKit/
  AGENTS.md / CLAUDE.md / README.md / LICENSE
  package.json              # private, 0.0.0, engines node>=26, packageManager pnpm@12.23.0
  pnpm-workspace.yaml       # packages/*, minimumReleaseAge, onlyBuiltDependencies: []
  pnpm-lock.yaml
  tsconfig.base.json
  packages/
    core/                   # 型・契約・compilePolicy/authorize（外部依存0）
    validator/              # 生成validator（build時Ajv、runtimeはajv helperのみ）
    provider-casl/          # RuleMatchProvider（D1の判断次第）
  test/{contracts,property,consumer}/   # fixture・差分・tarball consumer
  scripts/{build-validators,measure,package-check}/
  docs/{plan/v0.1,adr,measurements}/
  poc/g0/                   # 凍結。A1で参照しない
```

## 5. 試験・ベンチ計画（Phase別）

| Phase | 試験 | ベンチ |
|---|---|---|
| A1 | fixture（F/P）全件を両provider、差分試験（seed固定、CIは2,000件、夜間20,000件）、不正入力、provider障害、tarball consumer | hot authorize p95、compile 256 rules、gzip（core/AuthZ） |
| I0 | 参照ホストの単体GET（SQLite 1表）、snapshot生成の不整合（未登録属性キー） | なし |
| D1/E1 | 投影の閉鎖性（property: 出力key⊆許可集合）、封印bytesの同一性、async世代 | JSON projection p95（10 KiB DTO） |
| I1 | 実SQLite複数接続、失効対更新、paging、outbox、epoch粒度（I10） | 一覧p95（10万rows） |

## 6. バックログ差分と最初のA1 Issue

パック（`docs/plan/v0.1/planning/issue-backlog.csv`）からの差分案:

- G0-01〜G0-05: **DONE**（G0-05は2026-12-03のPO決定で完了）。
- G0-02の残課題を新Issue **G0-06「Retraced保守状況の確認」**（I1-07の前提、P1）として追加。
- A1-01のscopeに「TypeScript 7.0.2/6.0.3の選定（D7）」「`node:test`構成（ADR-020）」を追加。
- A1-02に「Ajv生成物の`require()`書換えとbuild失敗検査」を追加。
- D1-02を「固定文字列マスク（redactは延期）」へ変更（D8で承認済み）。

### A1-01 monorepoとpure契約（最初のA1 Issue）

- 変更予定: ルート`package.json`・`pnpm-workspace.yaml`（ADR-019の設定）・`tsconfig.base.json`、`packages/core`の公開型（contracts/11 §1の`PolicyDefinition`、`CatalogDefinition`、`CompiledPolicy`、`AuthorizationRequest`/`Decision`、`ReasonCode`、`RuleMatchProvider`）とexports、依存境界の検査script。
- 実装しないもの: 評価ロジック（A1-02〜05）、CASL provider（A1-04）。
- 完了条件:
  - `pnpm install --frozen-lockfile --ignore-scripts` が成功し、lockfileが固定されている。
  - `packages/core`の依存が0で、DOM/Node型をimportしないことを検査scriptで確認（Q03の一部）。
  - 型定義がcontracts/11 §1と一致し、tscでbuildできる（D7で選んだ版）。
  - `node --test`が空でない最小テスト（exportsの存在）で成功。
  - PRに `Issue /変更範囲 /関係するINV /契約変更 /検証コマンドと結果 /依存差分 /残余リスク /次Issue` を記載。

## 7. 残余リスク・未検証

- Node-Casbinとの比較、`planAccess`のquery連携、memory/cold start、実tarball consumerは未実施（各記録に明記）。
- Retracedの保守状況は未確認（G0-06）。
- 計測は負荷・温度を制御していない開発機での初期値。
- このPoCの`evaluator.mjs`は仕様確認用で、製品コードではない（A1で改めてテスト駆動で実装する）。
