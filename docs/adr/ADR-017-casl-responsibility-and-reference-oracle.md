# ADR-017 | CASLの責務を明示し、参照matcherとの差分試験で採否を判断する

- Status: accepted（G0-05 D1、2026-12-03 PO決定。ADR-001の採用条件）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）

## Context

本設計では、候補抽出（kind/role/action/type）、属性の存在・型検証、mandatory denyの分離、field和集合、一覧の限定query planをAccessKitが担う。CASLに残るのはflat scalarへの`eq`/`in`/`eqPrincipalId`の照合だけで、CASLの強み（ルール順序、inverted rules、field pattern、`accessibleBy`）はI1では使わない。「認可エンジンを自作しない」原則と実態の差が大きく、依存の費用対効果が暗黙のままだった。

## Decision

- G0-03で、仕様から書いた参照matcherをテスト側（`test/`配下、製品パッケージには含めない）に置き、CASL providerと全fixture・property testで差分を取る。参照matcherは独立期待値と並ぶテストオラクルとする。
- 次を記録して採否を判断する:
  - CASLを使う利点: 上流の修正とテスト、型、将来の`@casl/prisma`等の利用可能性。
  - 費用: bundle増分、mongo-query意味論（配列の`$eq`、型の扱い）との差を埋める変換層、上流のmajor更新の追随。
- 結論の候補: (a) CASL providerを継続採用、(b) Provider portは残しCASL採用を保留。いずれもPO判断で、認可エンジンの自作（製品コードへの参照matcher昇格）を自動で決めない。

## Note（A1-04）

- 参照providerと、contracts/11 §1.2を直接書いた参照評価器は、`packages/core/test/support/`に置いた（試験専用で、製品パッケージには含めない）。
- CASL providerとの差分試験は`packages/provider-casl/test/authorize-casl.test.mjs`にある。ランダムなpolicyとrequestで、既定2,000件・20,000件とも不一致0だった。
- CIでの常時実行と夜間20,000件はA1-06で設定する。

## Note（A1-06）

- 参照providerと参照評価器を、ルートの`test/support/`へ移した。core・provider-casl・ルートの試験から共通に使う。
- fast-checkの差分property（CASL provider = 参照provider = 参照評価器）を`test/property/authorize.property.test.mjs`に追加した。生成器は、同じfieldで同じ演算子を2回使う条件を作らない（CASL providerが表現できる範囲）。
- CI（`.github/workflows/ci.yml`）では、PRとmainへのpushで既定2,000件、夜間のscheduleで20,000件を実行する。

## Alternatives

- 評価なしでCASL採用を確定: 費用対効果が説明できない。却下。
- 参照matcherを製品に採用: AGENTS.mdの「認可を自作しない」に反するため、本ADRの範囲外（別ADRとPO判断が必要）。

## Security invariants

INV-03（強制拒否優先）はproviderに依存させない。どちらの結論でも同じfixtureを通る。

## Compatibility

`RuleMatchProvider` portは変えない。

## Verification evidence

G0-03の差分試験結果、bundle計測、Q02。

## Rollback

provider portで差し替え可能な範囲に留める。
