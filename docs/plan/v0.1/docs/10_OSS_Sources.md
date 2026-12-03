# 10 | OSS調査参照一覧

調査基準日 2026-12-03 JST。以下の公開資料は選定根拠。上流のmain/latestは変化するため、G0で採用tag/commit、license、resolved dependencies、advisory、実環境試験を記録する。性能や互換性をこの資料だけで保証しない。

| ID | 公式資料 | 確認／採用時の論点 |
|---|---|---|
| S01 | [CASL repository](https://github.com/stalniy/casl), [define rules](https://casl.js.org/v7/en/guide/define-rules/), [npm](https://www.npmjs.com/package/@casl/ability) | 条件・field、順序で拒否が上書きされ得る。参照時npm表示7.1.3（採用版ではない） |
| S02 | [Node-Casbin](https://github.com/apache/casbin-node-casbin), [Casbin docs](https://casbin.org/docs/overview/) | 代替Provider、domain RBAC、policy effect |
| S03 | [Cedar](https://github.com/cedar-policy/cedar), [Cerbos](https://github.com/cerbos/cerbos), [OpenFGA](https://github.com/openfga/openfga) | 代替モデル、一覧計画、ReBAC。初期必須依存ではない |
| S04 | [@pinojs/redact README](https://github.com/pinojs/redact) | 非変更部分の参照共有、復元機能、削除。allow-listの代替ではない |
| S05 | [Ajv standalone](https://ajv.js.org/standalone.html), [security](https://ajv.js.org/security.html), [repository](https://github.com/ajv-validator/ajv) | build-time validator、runtime helperの残存。信頼済み固定Schemaに限定 |
| S06 | [Valibot](https://github.com/open-circle/valibot) | 軽量validator代替 |
| S07 | [jose](https://github.com/panva/jose), [remote JWKS](https://github.com/panva/jose/blob/main/docs/jwks/remote/functions/createRemoteJWKSet.md), [oauth4webapi](https://github.com/panva/oauth4webapi) | Web互換runtime、JWT検証。issuer/aud等はhost設定 |
| S08 | [Hono](https://github.com/honojs/hono) | HTTP framework。gatewayの認可は独自設計 |
| S09 | [Secretlint](https://github.com/secretlint/secretlint), [libphonenumber-js](https://github.com/catamphetamine/libphonenumber-js) | 定型検出候補。Secretlintは主用途がコード検査、API利用の適合性は未確認 |
| S10 | [Presidio project transition](https://presidio.dataprivacystack.org/project_transition/), [repo](https://github.com/data-privacy-stack/presidio), [docs](https://presidio.dataprivacystack.org/) | Data Privacy Stackへ移管。新GHCR配布を利用候補、検出精度とモデルlicenseは別試験 |
| S11 | [NeMo Guardrails](https://github.com/NVIDIA-NeMo/Guardrails), [developer docs](https://docs.nvidia.com/nemo/guardrails/latest/home) | AI input/output/retrieval/tool保護。認可の代替ではない |
| S12 | [Retraced](https://github.com/retracedhq/retraced), [releases](https://github.com/retracedhq/retraced/releases), [docs](https://github.com/retracedhq/docs) | 監査サービス。確認時のrelease一覧v1.13.1。採用版の保守状況・API・閲覧scope確認 |
| S13 | [Onyx](https://github.com/onyx-dot-app/onyx), [license](https://github.com/onyx-dot-app/onyx/blob/main/LICENSE), [access controls](https://github.com/onyx-dot-app/documentation/blob/main/security/architecture/access_controls.mdx), [docs](https://docs.onyx.app/) | CE文書の公開/所有者制約、権限同期は有償。API認証と隔離をI2で実機確認 |
| S14 | [fast-check](https://github.com/dubzzz/fast-check) | property/model-based testing、非同期schedule。devのみ |
| S15 | [Prood ADR-0003](https://github.com/TommyKammy/Prood/blob/main/docs/adr-0003-retraced-delivery-and-scope.md), [domain access](https://github.com/TommyKammy/Prood/blob/main/packages/domain/src/access.ts) | 前回検討で確認したホスト認可、scopeとoutbox設計。最新実装との適合はI1で再調査 |
| S16 | [Draflow](https://github.com/TommyKammy/Draflow), [Nobita](https://github.com/TommyKammy/Nobita) | 既存プロジェクトの埋め込み・依存分離思想。AccessKit coreは依存しない |

初期採用の判断は02章を参照。これらのOSSからコードをコピーした資料ではない。実装は公開APIの利用に限定し、ライセンス条項、NOTICE、商用／EE機能境界を採用時に確認する。
