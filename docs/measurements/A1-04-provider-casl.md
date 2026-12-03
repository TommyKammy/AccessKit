# A1-04 | CASL Provider

- 実施日: 2026-12-03 JST
- ブランチ: `a1/04-provider-casl`（main `1ee016a`の上）
- 受入: A04、A06、A07
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、@casl/ability 7.1.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/provider-casl/`（新規、`@accesskit/provider-casl`） | `RuleMatchProvider`のCASL実装。`createCaslProvider()`、`CASL_VERSION`、`PACKAGE_VERSION`、`PROVIDER_VERSION`をexportする。CASLは公開API（`createMongoAbility`、`subject`、`can`）だけを使う（ADR-001） |
| `packages/provider-casl/test/` | CASLの挙動の固定（10件）、provider単体（10件）、core経由のfixtureと差分試験（5件） |
| `scripts/check-boundaries.mjs` | provider-caslの境界を追加。依存は`@casl/ability`と`@accesskit/core`（型だけ）に限る。時刻・乱数・DOM/Node型も禁止する |
| ルート`tsconfig.json` | project referenceにprovider-caslを追加 |
| `pnpm-lock.yaml` | `@casl/ability 7.1.3`と`@ucast/*` 4パッケージ |
| ADR | ADR-001とADR-017に注記を加えた |

## 2. providerの設計

ADR-017のとおり、CASLが担うのは、候補として渡された各ruleの条件（`eq`、`in`、`eqPrincipalId`）の照合だけである。候補の抽出、属性の存在・型の検査、denyとgrantの分離、優先順位、fields、evidenceはcoreが行う（A1-03）。

| 項目 | 実装 | 理由 |
|---|---|---|
| ruleの単位 | 1 rule = 1 ability。denyとgrantを1つのabilityに入れない | CASLのabilityは順序に依存し、後のallowが前のinverted ruleを上書きする（S02） |
| subject | 常に実体（`subject()`を付けたattributesのコピー）で判定する | 型だけの`can()`は、条件付きruleが1つでもあればtrueになる（S03、A06） |
| 条件の変換 | `eq` → `$eq`、`in` → `$in`、`eqPrincipalId` → principal IDの`$eq`。同じfieldの別の演算子は、1つの演算子objectにまとめる（AND） | CASL 7.1.3では`$and`が、すべて一致しても**falseになる**ことを確認した。そのため`$and`は使わない |
| 表現できない条件 | 同じfieldに同じ演算子が2回（`eq`×2、`in`×2、`eq`と`eqPrincipalId`）なら、`prepare`が`unsupported`を返す。この場合compileは`UNSUPPORTED / provider`になる | Mongoのobjectではキーが衝突する。値を書き換えて合成する（集合の積など）と、AccessKit側の照合ロジックになってしまうため |
| `eqPrincipalId` | そのruleのabilityを、request時にprincipal IDで作る（CASLの慣用） | CASLの条件には主体を参照する変数がない |
| 属性の欠落・非scalar | `matchRules`が`invalid`を返す（coreは順位7で先に拒否する） | CASLは欠落を黙って「一致しない」とする。denyが一致しないことになるので、二重に防ぐ |
| attributes | 毎回、新しいobjectにコピーしてから`subject()`に渡す | `subject()`は渡したobjectに型タグを書き込み、凍結objectでは例外になる |
| handle | 空の凍結object。中身はモジュール内の`WeakMap`に置く。条件は`prepare`時に凍結コピーする | 呼出し側が準備済みのruleを変えられないようにする |
| version | `@accesskit/provider-casl@0.0.0+@casl/ability@7.1.3` | providerの実装かCASLの版が変われば、`CompiledPolicy`のキャッシュキーも変わる |
| 例外 | `prepare`・`matchRules`の内部例外は`provider_error`を返す | coreでも例外は`PROVIDER_ERROR`になる |

## 3. 検証

`pnpm install --frozen-lockfile --ignore-scripts && pnpm test`: **96 tests / pass 96 / fail 0**（A1-03の71件に25件を追加）。typecheck、`check:generated`、`check:boundaries`（core、provider-casl）も成功した。

| ファイル | 件数 | 内容 |
|---|---:|---|
| `test/casl-semantics.test.mjs` | 10 | 版の固定（インストールされたCASLと`CASL_VERSION`、`package.json`の厳密pin）。CASLの挙動を固定化した。順序依存、型だけの判定、欠落時の黙った不一致、型の厳密性、配列属性、同一field内の演算子のAND、`$and`がfalse、条件なし、ドット付きキー・任意演算子、`subject()`の書込みと凍結objectでの例外 |
| `test/provider.test.mjs` | 10 | 版の形式、`prepare`（表現できない条件9種、重複ID、読めないrule）、実体での判定とAND・rule間の独立・候補順、欠落と非scalarが`invalid`になること、偽造handle、凍結snapshotを変更しないこと、`prepare`後のrule変更が届かないこと、exports |
| `test/authorize-casl.test.mjs` | 5 | core経由で次の4つを確認し、最後に差分試験を行う |

`authorize-casl.test.mjs`で確認したこと:

- F01〜F32が全件、期待どおりになる。
- P01〜P16が、stub providerと同じstage・reasonCodeになる。
- 表現できない条件を含むpolicyは`UNSUPPORTED / provider`になる。
- denyとgrantの順序を逆にしても、F05・F14が`MANDATORY_DENY`になる（A04）。
- **差分試験**（seed 20261203、既定2,000件）: ランダムに生成したpolicyとrequestで、次を確かめた。
  - CASL providerと参照providerの判定が、providerVersion以外すべて一致する。
  - 両者が、A1-03の参照評価器（contracts/11 §1.2を直接書いたもの）とも一致する。

差分試験の生成条件と結果:

- policyのruleは1〜8個のgrantと0〜2個のdenyで、1ruleの条件は0〜3個。演算子・型・値・kind・role・fieldsはランダムに選ぶ。
- CASLが`UNSUPPORTED`を返したpolicyは118件（2,000件のrequestに対して）。そのすべてに、同じfieldで同じ演算子を2回使うruleが含まれることを確認した。
- 結果の分布（2,000件）: allow 377、NO_GRANT 1,279、MANDATORY_DENY 108、INVALID_INPUT 88、TENANT_MISMATCH 89、INACTIVE 59。
- `AK_RUNS=20000`でも不一致は0だった（allow 4,391、MANDATORY_DENY 1,467など）。`AK_SEED=7`でも全件成功した。

**試験が欠陥を検出すること:** build済みの`dist/provider.js`に12通りの欠陥を1つずつ入れ、毎回試験が失敗することを確認した（失敗件数1〜8）。

- 型だけの`can()`。
- 存在検査なし、scalar検査なし。
- 同一演算子の上書き。
- 呼出し側のattributesをCASLへ渡す。
- `eqPrincipalId`に固定値を使う。
- 条件をコピーしない。
- `$in`の先頭値だけを使う。
- 未知IDを無視する。
- ドット付きfieldを許す、空の`in`を許す。
- 重複IDを許す。

## 4. 性能・サイズ（初期値）

計測は他のプロセスが動いている状態で行い、負荷と温度は制御していない。1回のrunの値で、08の「独立3 run」は満たしていない。

| 項目 | CASL provider | 参照provider（試験用） |
|---|---|---|
| hot authorize、典型32 rules・各4条件（`eqPrincipalId`なし） | p50 0.023 / p95 0.030 / p99 0.057 ms | p95 0.014 ms |
| 同上、grantの半数が`eqPrincipalId` | p50 0.042 / p95 0.049 / p99 0.083 ms | p95 0.015 ms |
| 同上、28 grantすべてが`eqPrincipalId` | p50 0.059 / p95 0.068 / p99 0.101 ms | p95 0.015 ms |
| 例のpolicy、F01（allow） | p95 0.0060 ms | p95 0.0037 ms |
| 例のpolicy、F05（mandatory deny） | p95 0.0042 ms | p95 0.0032 ms |
| compile 256 rules（61,408 bytes、各2条件、半数が`eqPrincipalId`） | p50 0.76 / p95 1.55 ms（500回） | p50 0.63 / p95 0.84 ms |

hot authorizeは20,000回、目標はp95 1 ms以下（08 §2）。`eqPrincipalId`のruleはrequestごとにabilityを作るため、その数に比例して遅くなる（G0-03と同じ傾向）。

サイズ（esbuild 0.28.2、minify、ESM、`gzip -9`）:

| bundle | bytes | gzip |
|---|---:|---:|
| `createCaslProvider`だけ（CASLと@ucastを含む） | 19,878 | 7,163 |
| core（`compilePolicy`、`authorize`）+ provider-casl | 83,805 | 17,036 |

AuthZ標準profileの目標は累積gzip 60 KiB以下（08 §2、暫定）。esbuildはA1-02・A1-03と同じく、`poc/g0`に入っているものを使い捨てのscriptから使った。

## 5. 依存差分

- 追加: `@accesskit/provider-casl`のdependencyとして`@casl/ability 7.1.3`を厳密pinで追加した。推移的に`@ucast/mongo2js 2.0.0`、`@ucast/core 2.0.0`、`@ucast/js 4.0.1`、`@ucast/mongo 3.0.0`も入る。
- 版、license、advisoryはG0-02で確認済み。lockfileのintegrityは、G0のPoC（`poc/g0/pnpm-lock.yaml`）と5件とも一致した。
- `minimumReleaseAge`（14日）のsupply-chain検査を通った。7.1.4は14日未満のため対象外。
- `@accesskit/core`は、peerDependencyとdevDependency（`workspace:*`）にした。provider-caslはcoreを型としてだけ参照し、runtimeではimportしない。
- `pnpm audit`: No known vulnerabilities found。
- `@accesskit/core`の依存は0のまま（`check:boundaries`）。

## 6. 安全上の残余リスク・未検証

- **同じfieldに同じ演算子を2回使うpolicyは、CASL providerでは使えない:** compileが`UNSUPPORTED`になる。値の合成（`in`の積など）で表現することもできるが、AccessKit側の照合ロジックになるので採らなかった。必要になればADRで扱う。
- **CASLの上流の挙動:** `$and`がfalseになるなど、CASLには黙って不一致になる挙動がある。providerは`$eq`と`$in`だけを生成し、挙動は`casl-semantics.test.mjs`で固定している。CASLの版を上げるときは、この試験と差分試験を通すことを条件にする（厳密pin）。
- **Apache-2.0の推移的依存:** `@ucast/*` 4パッケージはApache-2.0で、NOTICEファイルを含む。provider-caslは依存として宣言するだけで、同梱はしない。ただし、consumerがbundleする場合はLICENSEとNOTICEの表示が必要になる。配布時の扱いは、A1-06の実tarball consumerで整理する。
- **単一保守者:** CASLと`@ucast/*`は保守者1名（G0-02）。Provider portと参照providerによる差分試験で、差し替えられる状態を保つ（ADR-017）。
- **`eqPrincipalId`の性能:** requestごとにabilityを作る。28 ruleでもp95 0.07 msで目標内だが、rule数に比例する。
- **handleの共有:** handleの中身はモジュール単位の`WeakMap`にあるので、同じモジュールが作った別のprovider objectでも使える。中身は同じコードで作られるため、判定は変わらない。
- **試験の共有:** 参照providerと参照評価器はcoreの`test/support/`にあり、provider-caslの試験からも相対pathで読んでいる。A1-06で共通の試験ディレクトリへ移すか検討する。
- **未実施:** fast-checkによるproperty試験（自前の決定的PRNGで代用）、実tarball consumer、CI、memory計測（いずれもA1-06以降）。
