# A1-06 | 契約とproperty試験

- 実施日: 2026-12-04 JST
- ブランチ: `a1/06-contract-property`（main `b29b2e3`の上）
- 受入: A01〜A12、Q03（A1のGate条件。08 §4）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3、esbuild 0.28.2

## 1. 変更範囲

製品の判定ロジックは変更していない。

| 対象 | 内容 |
|---|---|
| `test/support/`（移動） | fixture、参照provider、参照評価器を`packages/core/test/support/`から移した。core・provider-casl・ルートの試験から共通に使う（A1-04 §6の残課題） |
| `test/support/arbitraries.mjs`（新規） | fast-checkの生成器。例のcatalogに対する正しいpolicyと、順位1を通るrequestを作る |
| `test/property/authorize.property.test.mjs`（新規、21件） | 差分propertyが1件。A02〜A12のpropertyが10件で、これをCASL providerと参照providerの両方で実行する（10件×2） |
| `scripts/package-check.mjs`・`scripts/clean.mjs`（新規）、`test/consumer/`（新規） | 実tarball consumer（Q03、ADR-011）。`pnpm run package:check` |
| `.github/workflows/ci.yml`（新規） | PRとmainへのpushで実行するCI、夜間20,000件 |
| ルート`package.json` | devDependenciesを追加した。fast-check 4.10.3、esbuild 0.28.2、`@accesskit/core`・`@accesskit/provider-casl`（`workspace:*`。ルートの試験から使う）。`package:check` scriptも追加した |
| `tsconfig.base.json` | `sourceMap`と`declarationMap`をfalseにした（§4.3） |
| ADR | ADR-011・017・020に注記を加え、一覧を更新した |
| `docs/measurements/A1-06-sbom.cdx.json` | 製品workspaceのSBOM（CycloneDX 1.7、17 components） |

## 2. 受入条件と試験の対応（A1 Gate）

すべての試験は`pnpm test`で実行する。Q03の一部だけは`pnpm run package:check`で実行する。fixtureは凍結パックの`authorization-cases.json`（F01〜F32）と`policy-invalid-cases.json`（P01〜P16）で、stub/参照providerとCASL providerの両方で全件一致した。

| ID | 主な試験 |
|---|---|
| A01 | `core/test/authorize.test.mjs`（provider障害）、`core/test/fields-evidence.test.mjs`（grantなし・provider未設定）、consumerの`app.mjs`（provider未設定） |
| A02 | F cases、`authorize.test.mjs`（全組合せ）、property A02（全roleでも別tenantはallowにならない） |
| A03 | F cases、`authorize.test.mjs`、property A03（providerを呼ばない） |
| A04 | F05/F14（rule順を逆にしても同じ）、property A04/INV-03（denyの追加）とA04（rule順の入替え） |
| A05 | `fields-evidence.test.mjs`、property A05（catalog順・重複なし・凍結） |
| A06 | `provider-casl/test/casl-semantics.test.mjs`・`provider.test.mjs`（実体subject）、property A06/A10 |
| A07 | `casl-semantics.test.mjs`（`in`・`eq`の型の厳密性）、`provider.test.mjs`、property A07 |
| A08 | `core/test/compile-policy.test.mjs`、`test/scripts/validators.test.mjs`（P cases schema段、上限、unknown、危険key） |
| A09 | `compile-policy.test.mjs`（P cases semantic段、byte上限、版不一致） |
| A10 | F15/F19/F20、property A06/A10とA10（human向けgrantだけでは、serviceはallowにならない） |
| A11 | `authorize.test.mjs`（順位の全組合せ）、property A11（未登録roleは`ignoredRoleCount`だけを変える） |
| A12 | `compile-policy.test.mjs`（凍結、digestとprovider版への束縛、部分有効化なし）、property A12（同一入力で同一判定、compile後のpolicy変更が届かない） |
| Q03 | `test/scripts/check-boundaries.test.mjs`・`check:boundaries`（ソースの依存境界）、`package:check`（実tarball。§4） |

## 3. property試験（fast-check）

生成器（`test/support/arbitraries.mjs`）:

- **policy:** denyは0〜2個、grantは1〜8個。各ruleについて、条件（0〜3個）、`principalKinds`、role、action、fieldsをランダムに選ぶ。denyは`roles: []`（全主体）も作る。
  - 同じfieldで同じ演算子を2回使う条件は作らない。CASL providerで`UNSUPPORTED`になるため（A1-04 §6）。
- **request:** 順位1の形を満たす。属性は約5%ずつ欠ける。未登録role（約10%）、別tenant、無効な主体・所属、古いepochも、それぞれ低い確率で混ぜる。

seedは`AK_SEED`（既定20261203）、件数は`AK_RUNS`（既定2,000）で、A1-02〜A1-05の自前PRNGの試験と同じ変数を使う。失敗すると、fast-checkがseed・path・縮小した反例を出力する。

| property | 内容 |
|---|---|
| 差分（ADR-017） | CASL provider、参照provider、参照評価器（contracts/11 §1.2を直接書いたもの）で、判定がproviderVersion以外すべて一致する。到達できる順位（allow、NO_GRANT、MANDATORY_DENY、INVALID_INPUT、TENANT_MISMATCH、INACTIVE、STALE_CONTEXT）が、それぞれ件数の0.2%以上生成されることも確かめる |
| A02 | principalかresourceのtenantを変えると、全roleを持っていてもallowにならない（`TENANT_MISMATCH`か、それより前の`STALE_CONTEXT`） |
| A03 | 無効な主体・所属は`INACTIVE`、古いepochは`STALE_CONTEXT`。どちらもproviderを一度も呼ばない |
| A04/INV-03 | 任意の位置にdenyを1つ加えても、新たなallowもfieldの増加も起きない |
| A04 | denyとgrantの順序を入れ替えても、outcome・reasonCode・fields・一致IDの集合が同じ |
| A05 | allowのfieldsは`action.fields − hardProhibited`の部分集合で、catalog順、重複なし、凍結されている。allow以外は`fields`を持たない |
| A06/A10 | allowの根拠のgrantはすべて、主体のkind、主体の持つrole、request.action、resource.typeに当てはまる |
| A10 | すべてのgrantをhuman向けにすると、serviceはallowにならない |
| A07 | 候補ruleが参照する属性が欠けていれば`error`。属性が欠けたままallowになるのは、根拠のgrantがその属性を参照しない場合に限る |
| A11 | 未登録role（大文字小文字・空白の違い、`:`入りを含む）を重複して加えても、判定は変わらず、`ignoredRoleCount`だけが異なる値の数だけ増える |
| A12 | 同じcompiled・同じrequestなら同じ判定。もう一度compileしても同じ判定。compile後に元のpolicy objectを空にしても、判定は変わらない |

結果（2,000件、seed 20261203）: 21件すべて成功した。差分propertyの結果の分布は次のとおり。

| 結果 | 件数 |
|---|---:|
| allow | 384 |
| NO_GRANT | 1,046 |
| MANDATORY_DENY | 168 |
| INVALID_INPUT | 123 |
| INACTIVE | 119 |
| TENANT_MISMATCH | 98 |
| STALE_CONTEXT | 62 |

`AK_RUNS=20000`（全試験127件で約46秒）と`AK_SEED=7`でも、全件成功した。

**試験が欠陥を検出すること:** build済みのdistに13通りの欠陥を1つずつ入れ、property試験（`test/property/`）だけで毎回失敗することを確認した。

| 対象 | 欠陥 |
|---|---|
| core（11通り） | tenant検査がprincipal側だけ、tenant検査なし、`membershipActive`を無視、denyよりgrantを優先、先頭のdenyだけを見る、grantの`principalKinds`を無視、未登録roleを正規化して採用、欠落検査がgrantだけ、fieldsをgrant順にする、fieldsを凍結しない、`ignoredRoleCount`で重複を数える |
| CASL provider（2通り） | 型だけの`can()`、最初の一致後はすべて一致とする |

## 4. 実tarball consumer（Q03、ADR-011）

`pnpm run package:check`は、まず`scripts/clean.mjs`で各パッケージの`dist`と`tsconfig.tsbuildinfo`を消し、`tsc -b`でbuildし直してから`scripts/package-check.mjs`を実行する。以前の設定でbuildした出力（A1-06より前のsource mapなど）がtarballに入らないようにするためである（PRレビューの指摘）。一時ディレクトリで作業し、終われば削除する（`--keep`で残す）。

### 4.1 tarball

各パッケージを`pnpm pack`し、中身を検査する。

- 入っているのは`package.json`、`LICENSE`、`dist/**/*.js|*.d.ts`だけ。
- 詰められた`package.json`に`workspace:`が残っていない。
- 依存は次のとおりで、これ以外はない。
  - core: dependency・peerDependencyともに0。
  - provider-casl: dependencyは`@casl/ability` 7.1.3、peerDependencyは`@accesskit/core` 0.0.0。
- `private: true`のまま（publishはPOの承認まで行わない）。
- 中のすべてのimportは、相対pathか、宣言した依存に限る。provider-caslの`.js`はcoreをimportしない。coreは型（`.d.ts`）だけで参照する。

| パッケージ | ファイル数 | tarball bytes |
|---|---:|---:|
| `@accesskit/core` | 20 | 28,476 |
| `@accesskit/provider-casl` | 6 | 3,834 |

### 4.2 consumer

workspaceの外の空ディレクトリに`package.json`を置き、tarballを`file:`で指定してinstallした。consumerの`pnpm-workspace.yaml`にもADR-019の設定を置き、`--ignore-scripts`を付けた。

- **実行（`test/consumer/app.mjs`）:**
  - importがconsumerの`node_modules`内に解決され、workspaceのソースへ逃げない。
  - 公開exportの一覧が期待どおりで、内部モジュールへのdeep importは`ERR_PACKAGE_PATH_NOT_EXPORTED`になる。
  - CASL providerでF01〜F32が全件期待どおり。providerなしのcompileは`INVALID_POLICY / provider`になる。
- **型検査（`test/consumer/app.ts`）:** 公開された`.d.ts`を、consumer自身のstrict設定（`exactOptionalPropertyTypes`、`noUncheckedIndexedAccess`、`skipLibCheck: false`）で検査した。判定のunionの絞り込み、`createCaslProvider()`の`RuleMatchProvider`への代入を確かめた。deep importと`semanticsVersion`の誤りが型エラーになること（`@ts-expect-error`）も確かめた。
- **bundle（esbuild、`platform: 'neutral'`、minify、ESM、`gzip -9`）:**
  - `neutral`でbundleできたので、Nodeの組込みmoduleをimportしていない。
  - 出力にbyteを残したmoduleを、entryごとに許可した範囲と照合した（使わない機能が混入していないこと）。

| entry | 内容 | bytes | gzip | 予算（08 §2） | 出力に残ったmodule |
|---|---|---:|---:|---:|---|
| core-constants | `REASON_CODES`だけ | 334 | 244 | — | `constants.js`だけ（compile・validatorは入らない） |
| core-authz | `compilePolicy`、`authorize` | 63,791 | 10,004 | 20 KiB | coreだけ（CASLは入らない） |
| provider-casl | `createCaslProvider`だけ | 19,895 | 7,164 | — | provider-casl、`@casl/ability`、`@ucast/*`（coreは入らない） |
| authz-profile | core + provider-casl | 83,850 | 16,901 | 60 KiB | 上の和集合 |

A1-03（9,999 B）・A1-04（17,036 B）の値は、`poc/g0`のesbuildを使い捨てのscriptから使って計測したもの。今回はconsumerにinstallしたtarballから計測した（A1-02 §4で持ち越した再現手順）。差は、source mapのコメントがなくなった分などである。

**検査が欠陥を検出すること:** 次の11通りを1つずつ入れ、毎回`package:check`が失敗することを確認した。

- distにmapファイルがある。
- distにソースファイルがある。
- coreが`node:fs`をimportする。
- coreが`fs`をimportする。
- constantsがcompileを使う（core-constantsに混入）。
- coreが`@casl/ability`をimportする。
- provider-caslのruntimeがcoreをimportする。
- `exports`に`./dist/*`を開ける。
- coreにdependencyを足す。
- 判定の結果を変える（F casesで失敗）。
- `.d.ts`から型を1つ落とす（consumerのtscで失敗）。

最初の版の検査は、副作用だけのbare import（`import '@casl/ability'`など）を見逃した。`sideEffects: false`のため、bundleから落ちるからである。tarball内のimportを静的に照合する検査を加えて、検出できるようにした。

### 4.3 source map（A1-01 §6の残課題）

`dist`のsource mapと`.d.ts` mapは、tarballに入らない`src`を指していた。tarballからmapだけを除くと、`.js`と`.d.ts`末尾の`sourceMappingURL`が存在しないファイルを指したまま残る。そこで、buildでmapを出力しないことにした（`tsconfig.base.json`）。

distはtscの出力で、コメントも残っており、そのまま読める。試験の失敗時のstackは、`dist`の行番号を指す。

### 4.4 third-partyのlicense（A1-04 §6の残課題）

provider-caslを使うconsumerには、次が入る。

- `@casl/ability`（MIT）。
- `@ucast/*` 4パッケージ（Apache-2.0、いずれもNOTICEファイルあり）。

AccessKitのtarballは依存を宣言するだけで、これらを同梱しない。`package:check`はbundleに入ったパッケージとlicenseを出力する。consumerがbundleして配布する場合は、Apache-2.0のLICENSEとNOTICEの表示が必要になる。これはconsumer側の義務で、公開時のREADMEに記載する（publishの判断はPO）。

## 5. CI

`.github/workflows/ci.yml`の構成:

- **実行の契機:** PR、mainへのpush、夜間のschedule（UTC 18:17）、手動。
- **OS:** `ubuntu-24.04`（Linux x64）と`macos-15`（arm64）の2つ。
- **手順:**
  1. Node 26.13.0、pnpmは`packageManager`の版。
  2. `pnpm install --frozen-lockfile --ignore-scripts`
  3. `pnpm test`
  4. `pnpm run package:check`
  5. `pnpm audit`
- **件数:** `AK_RUNS`は通常2,000、scheduleでは20,000。

供給網の扱い（ADR-019に準じる）:

- 権限は`contents: read`だけで、checkoutはcredentialを残さない。secretは使わない。cacheも使わない（`package-manager-cache: false`）。
- actionはcommit SHAで固定し、公開から14日以上経った版を選んだ。

| action | 版 | 公開日 | commit |
|---|---|---|---|
| actions/checkout | v7.0.1 | 2026-07-20 | `3d3c42e5aac5ba805825da76410c181273ba90b1` |
| actions/setup-node | v7.1.0（v7.2.0は14日未満） | 2026-10-08 | `949feb2413d6458794dcd2491c4babbbce0c15c1` |
| pnpm/action-setup | v6.1.1 | 2026-11-03 | `73e46992e05b19abd31f2f3c20e0e7370d762115` |

**結果（PR #9、`pull_request`）:** commit `26e2a3a`と`39e801c`で、両OSとも成功した。

| job | 環境 | `pnpm test` | `package:check` | `pnpm audit` |
|---|---|---|---|---|
| verify (ubuntu-24.04) | node v26.13.0 linux-x64、pnpm 12.23.0 | 127 / pass 127 | ok（型検査ok） | No known vulnerabilities found |
| verify (macos-15) | node v26.13.0 darwin-arm64、pnpm 12.23.0 | 127 / pass 127 | ok（型検査ok） | No known vulnerabilities found |

**未検証:** 夜間のschedule（20,000件）は、mainにマージされるまで動かない。workflowの文法はローカルで検査していない（actionlint等は未導入）。

## 6. 依存差分

ルートのdevDependenciesに、次を正確な版で追加した。いずれもG0-02で採用（dev）と決めたものである。

| パッケージ | 版 | 用途 |
|---|---|---|
| fast-check | 4.10.3 | property試験 |
| esbuild | 0.28.2 | consumer bundleの計測 |

- 推移的に入るもの:
  - fast-checkから`pure-rand 8.4.2`。
  - esbuildから`@esbuild/*`のplatform別optional package。lockfileには26件を記録しており、installされるのは実行環境の1件だけ。
- lockfileのintegrityを、G0のPoC（`poc/g0/pnpm-lock.yaml`）と比べた。対象は次の5件で、すべて一致した。
  - fast-check、pure-rand、esbuild
  - `@esbuild/darwin-arm64`、`@esbuild/linux-x64`
- 供給網の検査:
  - `minimumReleaseAge`の検査を通った。
  - `pnpm audit`: No known vulnerabilities found。
- `@accesskit/core`・`@accesskit/provider-casl`の依存は変わらない。coreの依存は0のまま。
- SBOM: `pnpm sbom --sbom-format cyclonedx`で`A1-06-sbom.cdx.json`を生成した（17 components、installされたplatformの分だけ）。

## 7. 安全上の残余リスク・未検証

- **夜間CIは未実行:** PRのCIは、Linux x64とmacOS arm64の両方で成功した（§5）。夜間のschedule（20,000件）は、mainへのマージ後に初めて動く。
- **生成器の範囲:** policyの生成器は、例のcatalog（Ticketの1型、4属性、2 action）に限る。複数の型、`hardProhibitedFields`のあるcatalogは、A1-03・A1-05の個別の試験で扱っている。同じfieldで同じ演算子を2回使う条件は、CASL providerで`UNSUPPORTED`になるため生成しない。参照providerだけの試験（A1-03）では扱っている。
- **参照評価器との共通の誤り:** 参照評価器と参照providerは、契約の本文から独立に書いたものである。ただし、本文の解釈を同じように誤れば、差分試験では検出できない。fixture（独立期待値）と個別試験で補う。
- **`pnpm audit`による失敗:** 新しいadvisoryが出ると、変更と無関係のPRでもCIが失敗する。未検証をpassにしない方針（07 §4）として、このままにする。
- **Node 24、Workers等:** 実検証していないので、supportedとは書かない（07 §4）。
- **性能の独立3 run（08 §2）:** 未実施。hot authorizeとcompileの値は、A1-03・A1-04の1 runの値のまま。
- **memory計測:** 未実施（08 §2）。
- **publish:** 両パッケージとも`private: true`。publishと公開READMEは、POの判断を待つ。
