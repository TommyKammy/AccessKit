# G0-02 | 依存候補の採否・供給網

- 実施日: 2026-12-03 JST
- 受入: Q01
- 情報源: npm registry（`npm view`）、GitHub Advisory Database（`gh api /advisories`）、`pnpm audit`、`pnpm licenses list`、`pnpm sbom`
- SBOM: [G0-02-sbom-poc.cdx.json](G0-02-sbom-poc.cdx.json)（CycloneDX 1.7、poc/g0の解決済み15コンポーネント）
- lockfile: `poc/g0/pnpm-lock.yaml`（integrity付き）

## 1. 導入ポリシー（PoCで適用、ADR-019で製品へ提案）

- 正確なバージョン指定（範囲指定なし）。
- **公開から14日以上経過した版のみ**（`pnpm-workspace.yaml` の `minimumReleaseAge: 20160`）。最新版が14日未満なら1つ前の版を選ぶ。
- `pnpm install --ignore-scripts`、`onlyBuiltDependencies: []`（依存のlifecycle scriptを実行しない）。
- 公式registry（`registry.npmjs.org`）のみ。

## 2. A1／G0で導入した依存

| パッケージ | 採用版 | 最新版（公開日） | 採用理由 | license | 直接依存 | advisory |
|---|---|---|---|---|---|---|
| @casl/ability | 7.1.3（2026-11-13） | 7.1.4（2026-12-01、14日未満） | 14日ルール | MIT | @ucast/mongo2js | GHSA-x9vf-53q3-cvx6（critical、prototype pollution、≤6.7.4）。7.xは対象外 |
| ajv | 8.20.0（2026-04-24） | 同左 | | MIT | fast-deep-equal, fast-uri, json-schema-traverse, require-from-string | GHSA-2g4f（`$data` ReDoS、<8.18.0）対象外。`$data`は無効化 |
| @pinojs/redact | 0.4.0（2025-10-14） | 同左 | | MIT | なし | なし |
| fast-check（dev） | 4.10.3（2026-11-18） | 4.11.0（2026-11-21、14日未満） | 14日ルール | MIT | pure-rand | なし |
| esbuild（dev、計測用） | 0.28.2（2026-08-08） | 同左 | | MIT | なし（platform別optional） | GHSA-g7r4（Windows dev server、<0.28.1）対象外 |

`pnpm audit`: **No known vulnerabilities found**（2026-12-03）。

### 解決済み依存（本番相当: CASL + Ajv + redact）

| パッケージ | 版 | license | 保守者数（npm） | 備考 |
|---|---|---|---:|---|
| @casl/ability | 7.1.3 | MIT | 1 | |
| @ucast/mongo2js / core / js / mongo | 2.0.0 / 2.0.0 / 4.0.1 / 3.0.0 | **Apache-2.0** | 1 | CASL経由。配布物にバンドルする場合はApache-2.0の表示義務（LICENSE同梱、NOTICEがあれば同梱）を確認 |
| ajv | 8.20.0 | MIT | 2 | |
| fast-deep-equal | 3.1.3 | MIT | 1 | Ajv生成validatorのruntime helper（`uniqueItems`）が使用 |
| fast-uri | 3.1.9 | BSD-3-Clause | 6 | 2026年に多数のadvisory（host confusion等）。**3.1.9は全advisoryの修正版**。Ajvのbuild時（`$ref`解決）だけで使われ、生成validatorのconsumerは読み込まない |
| json-schema-traverse / require-from-string | 1.0.0 / 2.0.2 | MIT | 1 / 1 | build時のみ |

## 3. 評価のみ（後続Phase、未導入）

| パッケージ | 最新版 | license | 状況・論点 |
|---|---|---|---|
| hono | 4.13.23 | MIT | 2026年にmiddleware迂回系のadvisoryが多数（最新は4.13.16で修正）。G1で採用する場合、固定route＋自前の境界検査を前提にし、`mount()`・`serveStatic`・`parseBody`等の機能は使わない方針を推奨 |
| jose | 6.2.19 | MIT | 既知advisoryは旧版（≤4.15.4）のみ |
| libphonenumber-js | 1.13.17 | MIT | |
| @secretlint/core | 14.1.0 | MIT | `engines: node>=22`。依存にdebug, picomatch等。D2でAPI利用の適合性を調査 |
| valibot | 1.5.0 | MIT | Ajv代替（不要と判断。§5） |
| @casl/prisma | 2.2.1 | MIT | I1はORM不使用のため対象外 |
| casbin | 5.51.1 | Apache-2.0 | 代替Provider候補。G0では比較対象外（CASL不適合が出なかったため） |
| vitest | 5.1.2（5.1.1が14日経過） | MIT | 依存13個。過去にcriticalのadvisory（UI/API server経由のファイル読取・RCE）。ADR-020で`node:test`を提案 |
| typescript | 7.0.2（2026-07-08） | Apache-2.0 | ネイティブ実装（platform別optional binary 20種）。6.0.3も選択肢。A1-01で両方を試し決定 |
| Retraced | v1.13.1（2024-11-06、最後のrelease） | Apache-2.0 | I1-07で確認した（[I1-07](I1-07-audit-port-retraced-mock.md) §2）。releaseとcommitは止まっている。採否はI1-09 |

## 4. 供給網の所見

- **単一保守者リスク**: CASL本体と@ucast/*は保守者1名。上流の停止に備え、Provider portで差し替え可能な境界を維持する（ADR-017）。
- **Apache-2.0の推移的依存**: CASLを入れると@ucast/*（Apache-2.0）が入る。AccessKitはMIT予定のため、配布形態（依存として宣言 vs バンドル）ごとに表示義務を整理する。
- **Ajvの依存木**: validatorパッケージがAjvをruntime依存にすると、consumerのinstall木にfast-uri等が入る（実行はされない）。生成validatorをAccessKitのdistにバンドルすれば依存は消えるが、上流コードの同梱になるため不採用（AGENTS.md）。advisory監視の対象に含める。

## 5. 採否（G0-05で確定）

| 依存 | 推奨 | 根拠 |
|---|---|---|
| @casl/ability 7.1.3 | 条件付き採用（ADR-017の評価結果による） | G0-03参照 |
| ajv 8.20.0（build時生成） | 採用 | G0-04参照。ESM出力の`require()`書換えが必要 |
| @pinojs/redact 0.4.0 | **導入延期** | I1は平坦なscalar DTOで固定文字列マスクで足りる。`serialize:false`の`restore()`と参照共有を境界外へ出さない制約が増えるため（G0-04） |
| fast-check 4.10.3 | 採用（dev） | |
| esbuild 0.28.2 | 採用（dev、計測と配布consumer試験） | |
| Valibot / Casbin / Cedar / Cerbos | 不採用（現時点） | 代替が必要な不適合が出ていない |
