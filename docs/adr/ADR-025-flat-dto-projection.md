# ADR-025 | 平坦DTOの投影は、判定と同じcompiled policy・同じ行に束縛し、field型はcoreの`describeAction`から得る

- Status: accepted（DOC-01、2026-12-05 PO決定。根拠: D1-01の単体・性質試験・実tarball consumer・参照ホスト、E1-04 Gate）
- 経緯: proposed（D1-01、2026-12-04。採否はPO）
- 追加: D1-02で`ActionDescription.writableFields`を加えた（ADR-026）
- 注記: D1-03で、decisionの束縛（手順1〜2）を内部の`bindDecision`に切り出し、write DTOの検証と共有した（ADR-027）。`projectRead`の振舞いは変えていない
- Date: 2026-12-04
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 04 §2（JSON保護）、contracts/11 §1（`CatalogDefinition`、`AuthorizationDecision`）、ADR-005（許可リスト投影を先に）、ADR-013（未登録入力）、ADR-015（compileとevaluateの分離）、I0-01の発見#5

## Context

04 §2は、認可に成功した後、許可fieldと登録済みcatalogの積集合で新しいtreeを作ることを求めている。

- 未知のキーや型は、whole responseを拒否する。
- 元のobject、getter、`toJSON`、Proxyを直接信頼しない。
- 型変換やdefault挿入で、暗黙に許可しない。

しかし、投影APIの入力の形は、契約に書かれていない。I0-01の参照ホストでは、ホストがfield→columnの対応で直接DTOを作った（発見#5）。そこで、次のことがホストに任されていた。

- **型:** `authorize`が返すのはfield名だけで、型を返さない。catalogのfieldの型（`AttributeType`）は`CompiledPolicy`の内部にあり、公開APIから読めない。投影側がcatalogの写しを別に持つと、判定に使ったcatalogとずれ得る。
- **束縛:** 投影に渡すdecisionが、同じcompiled policyで、同じresourceの同じversionについて出されたものかは、型では表せない。
- **読む値:** 判定に使った行と別の読込み（再読込み）の値を投影すると、検査した内容と出す内容が食い違う（S10）。

## Decision

### coreに`describeAction`を加える（契約の型の差分）

```ts
export interface ActionDescription {
  readonly catalogRef: CatalogRef;
  readonly resourceType: string;
  readonly action: string;
  readonly direction: 'read' | 'write';
  readonly typeFields: readonly { readonly name: string; readonly type: AttributeType }[]; // typeの全field（catalog順）
  readonly actionFields: readonly string[]; // action.fields − hardProhibitedFields（actionの順）
}
export declare function describeAction(compiled: CompiledPolicy, resourceType: string, action: string): ActionDescription | undefined;
```

- `compilePolicy`が返した`CompiledPolicy`だけに答える。偽造・複製したobject、未登録のtype・actionでは`undefined`を返す。
- 戻り値はfreezeする。compiled stateとは何も共有しない。
- 判定はしない。catalogのうち、投影（D1-01）とwrite DTO検証（D1-03）が必要な部分の読取り専用の写しである。

### `@accesskit/protector-json`の`projectRead`

```ts
export interface FieldSource { type: string; id: string; tenantId: string; version: string; values: Readonly<Record<string, unknown>> }
export function projectRead(compiled: CompiledPolicy, decision: AuthorizationDecision, source: FieldSource): ProjectionResult;
// { status: 'ok'; dto: FlatDto } | { status: 'error'; reasonCode: 'NOT_ALLOWED' | 'BINDING_MISMATCH' | 'INVALID_SOURCE' }
```

次の順で検査し、最初に当たったものを返す。例外は投げない。

1. **NOT_ALLOWED:** decisionが`allow`でない。
2. **BINDING_MISMATCH:** decisionが、このcompiled policyのものでない。
   - evidenceのpolicyRef・catalogRef・providerVersion・tenantが一致しない。
   - actionが登録済みのreadでない（write actionのfieldは開示に使わない。INV-08）。
   - decisionの`fields`に、`actionFields`外の名前か重複がある。
3. **INVALID_SOURCE:** sourceとvaluesが、plainなrecordでない。
   - plainなrecordとは、prototypeが`Object.prototype`か`null`で、自身のenumerableなdata propertyだけを持ち、キーが文字列だけのobjectをいう。
   - accessorは呼ばずに拒否する。
   - valuesに、typeのcatalog fields外のキーがある（ホストがcatalogの外の列を渡した）。
4. **BINDING_MISMATCH:** sourceのtype・id・tenantId・versionが、evidenceの`resourceType`・`resourceId`・`tenantId`・`resourceVersion`と一致しない。
5. **INVALID_SOURCE:** 許可fieldのうち存在する値が、catalogの型でない。
   - 型はstring（lone surrogateを含まない）、safe integer、booleanのいずれか。
   - 変換は、`-0`を`0`にすることだけである。

出力は新しいnull-prototypeのobjectで、freezeする。

- 中身は、許可され、かつsourceにあるfieldだけで、catalogのactionの順に並べる。
- 許可されたfieldがsourceにないときは、出力しない（default値やplaceholderを入れない）。
- 許可されていないfieldの値は、読まず、型も検査せず、出力しない。キーがcatalogのfieldかどうかだけを見る。

`outputSchemaOf(compiled, type, action)`は、readのactionについて、JSON Schema（2020-12）を返す。

- `additionalProperties: false`の閉じたobjectで、propertiesは`actionFields`。
- 全fieldをoptionalとし、型はcatalogに従う（integerはsafe integerの範囲）。
- schemaはcatalogからだけ作り、入力データからは作らない。

### パッケージの関係

- `@accesskit/protector-json`は、runtimeで`@accesskit/core`（`describeAction`）を呼ぶ。
- coreは**peerDependency**とする。dependencyとして別のcoreを持つと、`CompiledPolicy`の登録表（module state）が別になり、全decisionを`BINDING_MISMATCH`にしてしまう。
- 実tarballのconsumerで、同じcoreのinstanceが解決されることを試験する。

## Alternatives

- **投影側がcatalogの写しを持つ（`createProjector(catalog, catalogRef)`）:** coreのAPIは増えない。しかし、catalogの検証を二重に実装するか、検証していないcatalogを信じることになる。判定に使ったcatalogとの一致も、refの比較でしか言えない。却下。
- **投影をcoreに入れる:** パッケージが1つで済む。しかし01 §5は、protector-jsonを別パッケージとする（認可だけを使うホストにprojectionのcodeを入れない）。却下。
- **未許可fieldの値も型検査する（ADR-013の属性と同じ扱い）:** ホストの不整合を早く見つけられる。しかし、見せないfieldの値の性質（例: 壊れた文字列か）が、allowと404の違いとして1bit漏れる。値を読む必要もない。却下。キーがcatalogのfieldかどうかは、未許可fieldでも検査する。
- **sourceにないallow fieldをerrorにする:** NULLの列がある行を全件拒否することになる。I0-01の発見#3（NULLは「欠落」）と合わせて、出力から除く。出力schemaは全fieldをoptionalにして、これを表す。

## Security invariants

- INV-08: 開示fieldはreadのactionの範囲。write actionのdecisionは投影しない。
- INV-09: 新しいtree。未知のキー・型はwhole reject。placeholderで存在を示さない。
- INV-01: errorはallowにならない（投影の失敗は、ホストでは404。ADR-023）。

脅威はS07（新fieldの自動公開）とS10（検査した内容と配送内容の食い違い）。後者は、同じ行への束縛までで、bytesの封印はD1-02とE1で扱う。

## Compatibility

coreの公開APIに関数を1つ足す（既存の型・関数は変えない）。contracts/11 §1に、`ActionDescription`と`describeAction`を追記する案である。I1の参照ホスト、D1-02（mask）、D1-03（write DTO）は、この`describeAction`と`FieldSource`を前提にする。

## Verification evidence

D1-01（`docs/measurements/D1-01-flat-dto-allowlist.md`）:

- 単体試験と性質試験（D01、D02）。
- 実tarballのconsumer（同じcoreのinstance、型の試験）。
- 参照ホストのGETを`projectRead`に置き換え。
- 欠陥注入。

## Rollback

`describeAction`は読取り専用の追加なので、外しても判定は変わらない。投影をホスト実装に戻す場合は、protector-jsonを使わない形にする。その場合、検査の順序と同じ404の扱いは、ホストの責務になる。
