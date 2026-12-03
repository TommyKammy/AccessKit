# ADR-014 | ruleに`principalKinds`を持たせ、principal IDを種別横断で一意にする

- Status: accepted（G0-05 D2、2026-12-03 PO決定）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）

## Context

03 §1は「serviceに人間のロールを暗黙継承させない」としていたが、Ruleに主体種別の指定がなく、serviceに`employee` roleが付与されれば人間向けgrantがそのまま効いた。また`eqPrincipalId`はID空間が共通だと、serviceが人間の所有物の「所有者」に一致し得た。旧F15はservice主体の`id`が人間の`ownerId`と同じ`user-a`、rolesが空で、kindに関係なくNO_GRANTになるため、この性質を検証していなかった。

## Decision

- Rule（denyとgrant）に必須の`principalKinds: ('human'|'service')[]`（空不可）を追加する。候補抽出はkind → role → action → typeの順で絞る。
- denyの`roles: []`は「`principalKinds`に含まれる全主体」を意味する。
- principal IDはホスト内で種別横断に一意とする（例: serviceは`svc:`名前空間）。これはホストの責務で、AccessKitは検証できないためホスト統合試験で確認する。
- fixtureのF15を「service主体にemployee roleと`ownerId`一致を与えてもNO_GRANT」に改め、service向けgrantのF19/F20を追加する。

## Alternatives

- role catalogをkindごとに分ける: roleの重複定義が増える。ruleの明示の方が監査しやすい。却下（将来併用は可）。
- `eqPrincipalId`をhuman限定にする: serviceが自分の作成物を扱うユースケースを塞ぐ。ID一意性で足りるため却下。

## Security invariants

INV-06。

## Compatibility

policy schemaにrequiredが増える（v0.1のpolicyは無効になる）。実装前のため影響なし。

## Verification evidence

authorization-cases F15/F19/F20、policy-invalid-cases P13。A10、脅威S25。

## Rollback

`principalKinds`を任意にする場合は既定値を`["human"]`とし、serviceへ広がる既定値にはしない。
