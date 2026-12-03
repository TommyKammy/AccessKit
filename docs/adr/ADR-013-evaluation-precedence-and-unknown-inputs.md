# ADR-013 | 判定優先順位と未登録入力の扱いを固定する

- Status: accepted（G0-05 D2、2026-12-03 PO決定）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）

## Context

fixtureの期待値にreasonCodeが含まれるのに、複数違反が同時にある場合の優先順位が未定義だった。`UNSUPPORTED`と`INVALID_INPUT`の使い分け、主体の未登録role・resource attributesの未登録キーの扱いも未定義で、実装ごとに結果が変わり得た。未登録roleを一律errorにすると、IdP側でroleを追加しただけで全認可がerrorになる運用事故につながる。

## Decision

- 判定の優先順位をcontracts/11 §1.2の表で固定する。要点: 入力不正（error） → STALE_CONTEXT → TENANT_MISMATCH → INACTIVE → 候補属性欠落（error） → MANDATORY_DENY → NO_GRANT → allow。
- STALE_CONTEXTをtenant/activeより先にするのは、古いsnapshotの値に基づく理由を返さず、ホストに新snapshotでの再評価を促すため。
- 候補属性の欠落はmandatory denyより先にerrorとする（短絡で隠さない。03 §2）。
- 入力の扱い（contracts/11 §1.1）:
  - 主体の未登録role: 無視し、`ignoredRoleCount`に件数だけ記録。ruleは登録済みroleしか参照できないため、無視しても権限は増えず、`roles: []`の強制denyも弱まらない。
  - resource attributesの未登録キー: error。登録済み属性の型違反は候補か否かにかかわらずerror。欠落は候補が参照する場合のみerror。
  - `UNSUPPORTED`は契約上正しいが実装/Providerが扱えない場合に限る。

## Note（A1-03）

- 順位1・2のerrorの証跡はADR-022で決めた（request由来の値を含まない最小のerror evidence）。
- 順位1の具体的な形・上限と、順位1の中での判定順はA1-03で決めた（`docs/measurements/A1-03-authorize.md` §2）。reasonCodeがキーや要素の順序に依存しないよう、形（`INVALID_INPUT`）→件数（`LIMIT_EXCEEDED`）→要素（`INVALID_INPUT`）→文字列のbyte数（`LIMIT_EXCEEDED`）の順に検査する。

## Alternatives

- 未登録roleをerror: 安全側だが、IdPとcatalogの更新順序に強く依存し、全面停止を招く。却下。
- 未登録属性キーを無視: snapshot生成の不整合（列名の誤り等）を見逃し、条件属性の欠落と区別できなくなる。却下。
- TENANT_MISMATCHを最優先: 古いsnapshotで誤った理由を返し、再試行の判断を誤らせる。却下。

## Security invariants

INV-01（default deny）、INV-05、INV-07。どの順位でもallowにはならない。

## Compatibility

reasonCodeはホストの内部ログ・指標で使う。外部APIには出さない（11 §4）。

## Verification evidence

authorization-cases F16、F25〜F32。A11。

## Rollback

優先順位の変更はsemanticsVersionの変更として扱う。
