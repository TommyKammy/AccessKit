# ADR-027 | write DTOは、writeの判定と同じcompiled policy・同じresource version・同じactionに束縛し、許可されたfieldだけを受け付ける

- Status: accepted（DOC-01、2026-12-05 PO決定。根拠: D1-03の単体・性質試験・Ajvとの照合・欠陥注入、E1-04 Gate）
- 経緯: proposed（D1-03、2026-12-04。採否はPO）
- Date: 2026-12-04
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 03 §4（更新）、04 §2（「write DTOは別Schemaと許可fieldで検査する」）、contracts/11 §1（`AuthorizationDecision`）、ADR-025（投影の束縛、`describeAction`）、ADR-026（`writableFields`）

## Context

03 §4（更新）は、次のことを求めている。

- 更新できるfieldをallow-listで確認し、不明なキーは無視せず、要求全体を拒否する。
- 変更前のsnapshotで認可する。変更後の業務制約と追加の認可は、ホストが検証する。
- tenant・id・owner・role・classification・versionの変更は、一般のupdateから禁止し、別の管理コマンドにする。

04 §2は「write DTOは別Schemaと許可fieldで検査する」と定める。INV-08は、read許可をwriteに流用しないことを求める（受け入れ D04: 「read許可と分離、未知/禁止fieldは全体拒否」）。

しかし、write DTOを検証するAPIは、契約にない。D1-01の`projectRead`はread専用で、write actionのdecisionは`BINDING_MISMATCH`で拒否する。ホストが自分でdecisionの`fields`とクライアントの入力を照合すると、次のことがホストに任される。

- 入力objectの読み方（getter・prototype・Proxy）と、型の照合。
- decisionが、同じcompiled policyで、同じresource versionについて、このwrite actionのために出されたものか。
- 例えば、readの許可（titleとstatus）を、そのままupdateの許可として使う誤り。または、別のwrite action（例: escalate）の許可を、updateに使う誤り。

## Decision

### `validateWrite(compiled, decision, target, input)`

```ts
export interface WriteTarget { type: string; id: string; tenantId: string; version: string; action: string }
validateWrite(compiled, decision, target, input: unknown): WriteValidationResult
// { status: 'ok'; changes: FlatDto } | { status: 'error'; reasonCode: WriteErrorCode }
```

- `target`は、ホストがこれから行う書込み（認可したresource versionと、routeのaction）である。
- **`action`を`target`に明示する。** decisionのactionと一致しなければ、`BINDING_MISMATCH`である。readの許可も、別のwrite actionの許可も、このactionの代わりにならない。
- 例外は投げない。次の順で、最初に当たったものを返す。同じ区分の中では、入力のキーの順序に結果が依存しない。

| 順 | 条件 | reasonCode |
|---|---|---|
| 1 | decisionがallowでない | `NOT_ALLOWED` |
| 2 | 別のpolicy・catalog・provider・tenant、未登録のaction、readのaction、action外か重複したfields | `BINDING_MISMATCH` |
| 3 | targetが、5つのstringのキーだけを持つplain recordでない（ホストの誤り） | `INVALID_TARGET` |
| 4 | targetのtype・id・tenantId・version・actionが、decisionと一致しない | `BINDING_MISMATCH` |
| 5 | 入力が、自身のdata propertyだけのplain recordでない。空。typeのfield数よりキーが多い | `INVALID_INPUT` |
| 6 | typeのfieldでないキーがある（属性名、`__proto__`、`constructor`を含む） | `UNKNOWN_FIELD` |
| 7 | decisionが許可しないキーがある（必須禁止、readだけのfield、別のactionのfield、grantにないfield、id） | `FIELD_NOT_ALLOWED` |
| 8 | 値がcatalogの型でない（well-formedなstring、safe integer、boolean。nullも型変換もなし） | `INVALID_VALUE` |

- 成功したときの`changes`は、入力のfieldだけを、actionのfield順に持つ。新しいnull-prototypeのobjectで、freezeする。値はprimitiveで、`-0`は`0`にする。
- **部分更新**とする。許可されたfieldの、空でない任意の部分集合を受け付ける。空の入力は、何も変えない書込みなので拒否する。
- **nullは受け付けない。** fieldを消す書込みは、catalogに明示の表現を加えるまで扱わない（04 §2「型変換・default挿入による暗黙の許可は行わない」）。
- 理由は、区分のコードだけを返す。どのfieldが拒否されたかは返さない。クライアントに何を見せるかは、ホストが決める。

### decisionの束縛の共通化

D1-01の`projectRead`の手順1〜2（allow、policy・catalog・provider・tenant、actionの方向、fields ⊆ actionFields）を、内部の`bindDecision(compiled, decision, direction)`に切り出す。`projectRead`は`'read'`で、`validateWrite`は`'write'`で呼ぶ。`projectRead`の振舞いは変えない（D1-01の試験で確かめる）。

### `writeSchemaOf(compiled, resourceType, action)`

write actionの入力schema（JSON Schema 2020-12）を返す。

- 閉じたobject（`additionalProperties: false`）。
- propertyは、actionのfield − 必須禁止で、すべてoptional。型はcatalogのとおり。
- `minProperties: 1`。
- write actionでなければ`undefined`。

decisionは、これより少ないfieldしか許可しないことがある（`FIELD_NOT_ALLOWED`）。stringのwell-formedは、JSON Schemaで表せない。そのため、schemaは`validateWrite`より緩い。性質試験では、schemaが拒否する入力は`validateWrite`も拒否し、`validateWrite`が受け付ける入力はschemaにも適合することを確かめる。

### この関数が保証しないこと（ホストの責務）

- **変更後の業務制約と、追加の認可**（03 §4）。例えば、statusの遷移規則。
- **transaction内での再検証**: 現在のepoch、resource version、権限。業務更新、operation result、監査outboxを同時に確定する（03 §4）。`validateWrite`は、変更前のsnapshotに対するdecisionとの照合だけを行う。
- **入力のbyte上限**: 境界のJSON parseで適用する（04 §2）。`validateWrite`は、parse済みのobjectか、ホストが作ったplain objectを受け取る。
- **識別子・所有者を書けないこと**: catalogのwrite actionに、tenant・id・owner・role・classification・versionを入れないこと（catalogの管理者の責務）。catalogには「識別子」の印がないため、coreはこれを強制できない（ADR-026の`id`のmaskと同じ限界）。
  - S08（updateでtenant・role・ownerを書き換える）は、catalogのwrite field、管理専用のcommand、変更後の検証で防ぐ（06）。`validateWrite`は、catalogとdecisionにないfieldを確実に拒否する部分を担う。

## Alternatives

- **未知のキーを無視して、許可されたfieldだけを取り出す:** 03 §4の「不明キーは無視せず要求全体を拒否」に反する。クライアントの誤り（例: `Title`）も、意図した書込みの一部が黙って落ちることも、隠してしまう。却下。
- **`target`にactionを持たせず、decisionのactionをそのまま使う:** どのactionの許可でも、受け付けるfieldの検査は通ってしまう。例えば、escalateの許可（escalated・priority）で、updateのrouteがpriorityを書き換える。routeが行う操作を、ホストが明示する方が誤りに強い。却下。
- **拒否したfieldの一覧を返す:** policyの形（どのfieldが許可されていないか）を、ホストがそのままクライアントに返しやすくなる。また、一覧の長さに上限が要る。区分のコードだけにし、詳細はホストが入力と`writeSchemaOf`から作れるようにした。却下。
- **decisionごとのschemaを返す:** decisionが変わるたびにschemaを作ることになる。APIの文書（OpenAPIなど）には、actionごとの固定のschemaが向いている。decisionによる絞り込みは、`validateWrite`が行う。却下。
- **nullでfieldを消せるようにする:** catalogの型（`string`）に、nullの意味がない。ホストごとに解釈が分かれる。却下（必要になったら、catalogに明示の表現を加えるADRで扱う）。
- **coreに入れる:** coreは認可だけを扱い、DTOの扱いはprotector-jsonが持つ（ADR-025の投影と同じ）。認可だけを使うホストに入れない（01 §5）。却下。

## Security invariants

- INV-08: 更新できるfieldは、一致したgrantの和 ∩ action.fields − 必須禁止（decisionの`fields`）だけ。read許可はwriteに流用できない。別のwrite actionの許可も流用できない。
- INV-01: 束縛・入力・値のどれかに失敗すれば、書込みは許可にならない（例外も投げない）。
- 入力objectは信頼しない。自身のdata propertyだけを読み、getterは呼ばない。`changes`は新しいobjectで、入力への参照を持たない。

脅威はS07（新しいfieldの自動公開。writeでは自動受付）とS08（updateでの書換え）の一部。

## Compatibility

- contracts/11の型は変えない。protector-jsonに`validateWrite`、`writeSchemaOf`、`WRITE_ERROR_CODES`と型を加える。
- `projectRead`の振舞いは変えない（内部の共通化だけ）。
- E1-01（Enforcement composition）は、writeの経路で`validateWrite`の`changes`だけをホストの更新処理に渡す前提にする。
- 参照ホストには、まだwriteのrouteがない。transaction内の再検証と監査outboxを含めて、I1・E1で加える。

## Verification evidence

D1-03（`docs/measurements/D1-03-write-dto.md`）:

- 単体試験と性質試験（D04）。D04の独立のモデルと比べ、Ajvの`writeSchemaOf`とも照合する。
- 任意の値（`fc.anything`）で例外を投げないこと。
- 実tarballのconsumerと型。
- 欠陥注入。

## Rollback

- `validateWrite`を使わない場合は、ホストが03 §4の検査を自分で行う（推奨しない）。
- 理由の区分を減らす場合（例: `UNKNOWN_FIELD`と`FIELD_NOT_ALLOWED`を1つにする）は、コードの削除になるため、新しいADRで扱う。
