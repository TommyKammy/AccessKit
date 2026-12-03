# G0-03 | CASL最小適合PoC

- 実施日: 2026-12-03 JST
- 受入: Q02
- コード: `poc/g0/`（製品コードではない。`packages/`から参照しない）
- 実行: `cd poc/g0 && pnpm install --frozen-lockfile --ignore-scripts && pnpm test`
- 環境: Node v26.13.0 / darwin-arm64（Apple Silicon）、@casl/ability 7.1.3

## 1. 構成

| ファイル | 役割 |
|---|---|
| `src/evaluator.mjs` | strict/1の合成（`compilePolicy`、`authorize`）。contracts/11 §1.1〜1.3の優先順位・入力の扱いをそのまま実装。pure（時刻・乱数・I/Oなし） |
| `src/provider-casl.mjs` | `RuleMatchProvider`。CASLの公開APIのみ（`createMongoAbility`、`subject`、`can`） |
| `test/support/reference-provider.mjs` | 仕様から書いた参照matcher（テストオラクル、ADR-017） |
| `test/fixtures.test.mjs` | パックのfixture（authorization-cases F01〜F32、policy-invalid-cases P01〜P16）を両providerで実行 |
| `test/differential.test.mjs` | fast-checkでCASLと参照matcherの差分、安全性の性質 |
| `test/casl-semantics.test.mjs` | AccessKitが依存してはならないCASLの挙動を固定化 |

## 2. 結果

`pnpm test`: **133 tests / pass 133 / fail 0**（2026-12-03、PR #1レビュー対応後）。

| 項目 | 結果 |
|---|---|
| authorization-cases F01〜F32 | CASL provider・参照matcherとも全件期待値どおり |
| policy-invalid-cases P01〜P16 | 両providerで全件期待値どおり（stage・reasonCode一致、部分compileなし） |
| provider障害（例外、候補外ID、重複ID、不正戻り値、unsupported） | 全てerror（`PROVIDER_ERROR`/`UNSUPPORTED`）。allowなし |
| providerの`prepare`の例外・不正戻り値、rule一覧の改変 | rule一覧はprovider呼出し前にfreeze。改変・例外・不正値は全てprovider段のcompile error（部分compileなし）。F05/F14のmandatory denyは維持（`test/compile-guards.test.mjs`） |
| authorize時のprovider（候補ID配列の改変、候補外IDの追加、requestの改変、getter） | 候補ID配列とrequestはfreezeしたコピーをproviderに渡し、検証用の集合はprovider呼出し前に作る。F01で`agent-read`を追加するproviderは`PROVIDER_ERROR`（`internalNote`は出ない）。requestのgetterは1回だけ読む |
| policyRef・catalogRefと定義の対応 | id・revisionが渡した定義と違えばsemantic段の`INVALID_POLICY`（evidenceが別のcatalogを名乗らない）。digestの照合はホストの責務のまま（contracts/11 §1） |
| policy全体のbyte予算（04 §5、64 KiB） | compact JSONで64 KiBちょうどはcompile可、+1 byteは`LIMIT_EXCEEDED`。schemaだけでは総量を制限できないことも確認 |
| 不正なrequest（null、未知kind、`__proto__`キー、非整数、byte超過、rolesが文字列） | 全て`error / INVALID_INPUT` |
| 差分試験（CASL vs 参照） | seed 20261203。広域生成器と有効文脈の生成器でそれぞれ2,000件（既定）、追加で20,000件実行し不一致0 |
| 性質 | tenant不一致・無効主体・旧epochでallowなし／mandatory deny追加でallowが増えない／出力fields⊆action catalog／serviceはservice向けgrantのみ／同一入力で同一判定 |

有効文脈の生成器の分布（3,000件、seed 1）: allow 280、NO_GRANT 900、MANDATORY_DENY 1,193、INVALID_INPUT 627。

## 3. CASLの挙動（AccessKitが依存しないことを確認したもの）

| 挙動 | 観測 | AccessKit側の対策 |
|---|---|---|
| ルール順序 | 先に定義したinverted（forbid）を後のallowが上書きする | 1 rule = 1 ability。denyとgrantを別照会（ADR-003） |
| 型だけの判定 | 条件付きルールがあれば`can('read','Ticket')`はtrue | 常に`subject()`付きの実体で判定（S03） |
| 属性欠落 | 条件の属性が無いと黙ってfalse（denyなら「一致しない」になる） | 候補の全条件属性を事前検査しerror（A07） |
| 型の厳密性 | `$eq: 1`は`"1"`に一致しない | catalog型で事前検査 |
| 配列属性 | `$in`/`$eq`は配列の要素一致になる | 属性をscalarに限定 |
| ドット付きキー | `'a.b'`はネストしたpath | identifierで`.`を禁止 |
| 任意演算子 | `$regex`、`$ne`等が使える | AccessKitは`$eq`/`$in`しか生成しない |
| `subject()` | 渡したオブジェクトに型タグを書き込む | providerは属性のコピーを渡す |
| 主体相対の条件 | 条件にprincipal IDを埋め込む仕組みがない | `eqPrincipalId`を含むruleはリクエストごとにabilityを生成（CASLの慣用。下記の性能差の要因） |
| exports | `@casl/ability/package.json`はexports外 | provider版数は定数で持ちテストで照合 |

## 4. CASLの責務評価（ADR-017への入力）

**CASLが実際に担った処理**: 候補として渡された1ルールについて、平坦なscalar属性への`$eq`/`$in`照合を行うことだけ。候補抽出、属性の存在・型検査、deny分離、優先順位、field和集合、evidenceはすべてAccessKit側の実装（evaluator.mjs）。

| 観点 | CASL provider | 参照matcher（テストのみ） |
|---|---|---|
| 判定結果 | 差分0（固定fixture・20,000件の生成入力） | — |
| hot authorize p95（32 rules、eqPrincipalIdなし） | 約14µs | — |
| hot authorize p95（32 rules、半数がeqPrincipalId） | 約30µs | 約10µs |
| compile 256 rules（warm p50） | 約1.5ms | 約1.1ms |
| 配布サイズ（gzip、provider単体） | 6.6 KiB（@casl/ability + @ucast/* 4パッケージ） | 数十行 |
| 依存 | 5パッケージ、うちApache-2.0が4、保守者1名 | なし |
| 変換層 | `toMongo`（同一fieldの重複条件はMongo objectで上書きされるためunsupportedにする等の注意が必要） | 不要 |

**所見**: CASLはfixture上の意味論に適合し、性能目標（p95 1ms）にも大きく余裕がある。一方で、strict/1の範囲ではCASLが付加している価値は照合3演算に限られ、依存・ライセンス・単一保守者・変換層の費用がかかる。CASLを使う理由が出てくるのは、将来`@casl/prisma`等の上流クエリ生成を使う場合や、演算子を広げる場合である。

**推奨（PO判断）**: 次のどちらかをG0-05で選ぶ。AGENTS.mdに従い、参照matcherの製品化（自作）はこのPoCでは決めない。
- (a) CASL providerを採用継続（ADR-001をAccepted）。Provider portと参照matcherによる差分試験をCIで維持する。
- (b) Provider portは維持し、CASL採用を保留（ADR-001をDeferred）。製品providerの決定はA1-04までに別ADRで行う。

## 5. 実行できなかった・対象外のこと

- Node-Casbinとの比較（CASLで不適合が出なかったため未実施。02 §2.2の「必要最小限の比較」は未実施として残す）。
- 一覧のquery plan（`planAccess`）とCASLのクエリ連携（I1対象。`@casl/prisma`はORM不使用のため未評価）。
- 長時間・並列負荷下のメモリ評価（08 §2のmemory項目は未測定）。
