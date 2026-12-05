# ADR-026 | JSONの保護profileは固定文字列マスクで、応答はUTF-8のbytesに確定し、防御コピーだけを渡す

- Status: accepted（DOC-01、2026-12-05 PO決定。根拠: D1-02の単体・性質試験・型試験・実tarball consumer・参照ホスト、E1-04 Gate）
- 経緯: proposed（D1-02、2026-12-04。採否はPO）
- Date: 2026-12-04
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 04 §2（手順3〜5）、04 §5（出力1 MiB）、contracts/11 §3（`ProtectedResponse`、`ProtectionEvidence`、`ProtectionResult`）、ADR-005（投影→マスク→封印。redactは延期: G0-05 D8）、ADR-025（`describeAction`）

## Context

04 §2は、投影の後に、保護policyの`remove` / `mask` / `block`を適用するよう求めている。

- 必須禁止が最優先で、除外はマスクより強い。
- マスクは固定文字列。数値のmaskは、明示のunionかremoveで表す。
- 書込・識別用途のIDはマスクしない（誤操作させない）。
- 最後に、最終schema検証、byte上限、UTF-8 serializationを行う。rawへの参照を持たないbytesを内部で確定し、ホストには防御コピーを返す。

contracts/11 §3は、`ProtectedResponse`の形（`copyBytes()`は防御コピー）を定める。しかし、保護policyの形、エラーの種類、serializeの方法は定めていない。

D1-02で実装すると、次のことが分かった。

- **`JSON.stringify`は、serializeするobjectの`toJSON`を、prototypeからも探す。** 投影で`toJSON`キーを拒否しても、`Object.prototype`が汚染されていれば、確定bytesが変わり得る。
  - 仕様では、`toJSON`を探すのはobjectとBigIntの値だけで、primitive（string・number・boolean）には呼ばない。
  - そのため、primitiveだけを持つnull-prototypeのobjectなら、prototypeの汚染は届かない。
  - 当初はこれを誤解し、自前のserializerを書いた。しかし欠陥注入で、`JSON.stringify`に戻しても試験が通ることが分かり、仕様を確かめて取り下げた。
- **書き戻しの誤操作を防ぐには、writeのactionが受け付けるfieldを知る必要がある。** ADR-025の`describeAction`は、1つのactionの情報しか返さない。
- **`TextEncoder`は、pure packageの型環境（`lib: es2023`、`types: []`）にない。** DOMやNodeの型を入れずに、計測した値と同じbytesを作る必要がある。

## Decision

### 保護profile（ホストの信頼設定）

```ts
export interface JsonProtectionProfile {
  profileId: string;  // identifier
  revision: number;   // 正の安全な整数
  resourceType: string; action: string; // 登録済みのread action
  mask?: string;      // 1〜64 UTF-16単位、well-formed。maskのruleがあるときは必須
  rules: readonly { field: string; effect: 'remove' | 'mask' | 'block' }[];
}
compileProtectionProfile(compiled, profile, { maxOutputBytes? }): CompileProtectionResult
```

- `compileProtectionProfile`で1回だけ検証する。返したobject（`CompiledProtection`）は、そのcompiled policyに束縛し、registryに登録する。
- `protectRead`は、registryにあるものだけを受け付ける（偽造・複製は`INVALID_PROFILE`）。
- 次のいずれかに当たれば、`INVALID_PROFILE`と`detail`を返し、部分的な有効化はしない。
  - 自身のdata propertyだけでない、未知のキーがある。
  - read以外のactionを指定した。
  - actionが開示し得ないfieldにruleがある。
  - 1つのfieldに、2つ以上のruleがある。
- **maskは、string fieldだけに許す。** 数値・booleanは`remove`にする（04 §2.3）。
- **writeのactionが受け付けるfieldには、maskを許さない。** 利用者がmaskの文字列を書き戻す誤操作を防ぐ。
  - catalogには「識別子」の印がないため、writeのfieldでない`id`のmaskは拒否できない。識別に使うfieldは、maskでなくremoveにするか、規則を書かない（profileを書く管理者の責務）。
- **`maxOutputBytes`の既定と上限は1 MiB（04 §5）。** 上限を上げるには、別のADRが要る。

### `ActionDescription.writableFields`（ADR-025への追加）

```ts
readonly writableFields: readonly string[]; // typeのwrite actionのどれかが受け付けるfield − hardProhibited（catalog順）
```

ADR-025はproposedのため、同じ差分の追加として扱う。

### `protectRead(protection, decision, source)`

次の順で処理する。例外は投げない。

1. ADR-025の`projectRead`で投影する。失敗したときは、その理由を`error`で返す。
2. decisionのtype・actionが、profileと一致しない → `PROFILE_MISMATCH`。
3. 許可され、かつ存在するfieldに`block`がある → `blocked / BLOCKED_FIELD`。応答全体を出さない。
4. `remove`はキーごと除く。`mask`は固定文字列にする。
5. 最終schema検証（profileを適用した後のschemaに適合しない → `OUTPUT_INVALID`）。
6. primitiveだけを持つ新しいnull-prototypeのobjectを`JSON.stringify`でJSON textにし、自前のencoderでUTF-8 bytesにする。
   - 上限を超えたら`LIMIT_EXCEEDED`（切り詰めない）。
   - **`JSON.stringify`の前に**、JSONのescape（`\"`・`\\`・`\n`などは2 byte、その他の制御文字は`\u00XX`の6 byte）を含むUTF-8の長さを数え、上限で打ち切る。上限を超える応答では、JSON textを作らない（04 §5の早期打ち切り）。
     - 投影は文字列の長さを制限しない。数えずに`JSON.stringify`すると、例えば8 MiBのNUL文字は、拒否する前に48 MiBのJSON textになる（D1-02のPRレビューの指摘）。
   - encoderも同じ上限で数え直し、上限を超える領域は確保しない。
7. `ProtectedResponse`を返す。
   - `copyBytes()`は、呼ぶたびに新しいcopyを返す。
   - responseとevidenceはfreezeする。
   - decision・source・DTOへの参照は持たない。

### serialize

serializeするのは、protectReadが作った新しいnull-prototypeのobjectで、値はstring・safe integer・booleanだけである。

- `JSON.stringify`がこのobjectで`toJSON`を探しても、自身にもprototypeにもない。primitiveの値には探さない。
- そのため、`Object.prototype`・`String.prototype`などに`toJSON`を加えても、確定bytesは変わらない（試験で確かめる）。
- 文字列はlone surrogateを含まない（投影で拒否済み）。そのため、JSON textはwell-formedで、encoderは計測した値と同じbytesを作る。

### evidenceと型

- evidenceの`outcome`は、remove・maskを実際に適用したら`redact`、それ以外は`allow`。
  - `detectorVersions`は`[]`、`findingCount`は0（DLPはD2）。
- `ProtectionResult`の`reasonCode`は、contracts/11 §3では`string`である。これを閉じた`PROTECTION_ERROR_CODES`に狭め、各メンバーをread-onlyにする。
  - 戻り値は常に、契約の`ProtectionResult`に代入できる（型試験）。
  - `ProtectedResponse`と`ProtectionEvidence`は、契約と同じ型にする。

### ホストへの規約

- 200の本文は`copyBytes()`のbytesだけにし、何も足さない。
- `blocked`と`error`は、allow以外と同じ404にする（ADR-023）。
- 理由は、ホストのログと指標に出す。

### redactの採否

`@pinojs/redact`は採用しない（G0-05 D8の延期を、D1-02で確定する案）。

- 平坦DTOでは、固定文字列の置換で足りる。
- 新しい依存も、`restore()`と参照共有の制約もない。

nested DTOを扱う時点で、ADR-005のRollbackに従って再評価する。

## Alternatives

- **自前のserializerを書く:** global `JSON`の差し替えにも依存しない。しかし、それは同一プロセスに信頼されないcodeを入れる前提で、04 §2の範囲外である。prototypeの汚染は、null-prototypeのobjectで防げる。codeを増やさないため、却下（当初は実装したが、欠陥注入の結果で取り下げた）。
- **`TextEncoder`を使う:** 実行環境にはある。しかし、pure packageの型環境にないので、`declare global`か、DOMやNodeの型が要る（境界の検査で禁止）。自前のencoderは約40行で、platformのencoderとの差分を性質試験で確かめた。
- **maskを数値に許す（例: 0）:** 本物の値と区別できない。04 §2.3に反する。却下。
- **writeのfieldのmaskを許し、ホストの注意に任せる:** 04 §2.3の「誤操作させない」を、構成の検査で保証できない。却下。
- **profileをcore（`compilePolicy`）に入れる:** 保護は認可と独立した設定で、改訂の周期も違う。認可だけを使うホストに入れない（01 §5）。却下。
- **blockを、そのfieldの除去にする:** 「必須禁止が最優先」「whole body非配送」（04 §3の表）と食い違う。却下。

## Security invariants

- INV-09: 新しいtree。maskでplaceholderを作るのは、許可され、かつ存在するfieldだけで、未許可のfieldの存在は示さない。
- INV-10: 配送するのは確定bytesだけ。確定した後の変更、copyへの書込み、prototypeに加えた`toJSON`は届かない。
- INV-01: blocked・errorはallowにならない。

脅威はS07とS10。

## Compatibility

- contracts/11 §3の型は変えない。`ProtectionResult.reasonCode`を狭めるだけである（代入互換）。
- `ActionDescription`に`writableFields`を加える（ADR-025の差分への追加）。
- I1の参照ホストとE1（PEP）は、`protectRead`の`ProtectedResponse`を前提にする。
- DLP（D2）は、`detectorVersions`・`findingCount`と、`redact`の判定を拡張する。

## Verification evidence

D1-02（`docs/measurements/D1-02-fixed-mask-seal.md`）:

- 単体試験と性質試験（D03）。
- contracts/11 §3との型試験。
- 実tarballのconsumer。
- 参照ホストの200の本文を確定bytesにした。
- 欠陥注入。

## Rollback

- 保護profileを使わない場合は、規則のないprofileにする（投影とserializeだけ）。
- redactを採用する場合は、新しいADRで、profileの`mask`をadapterに置き換える。
- その場合も、bytesの確定と防御コピーは変えない。
