# D1-02 | 固定mask adapter・確定bytes

- 実施日: 2026-12-04 JST
- ブランチ: `d1/02-fixed-mask-seal`（main `e5b8a15`の上）
- 受入: D03（参照共有・serializer・検査後変更: 確定bytesにraw参照なし）。D01・D02は、profileを適用した後でも保たれることを確かめた
- 範囲（backlog）: redactの採否・参照防御
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3、Ajv 8.20.0（試験のみ）、esbuild 0.28.2

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/protector-json/src/profile.ts`（新規） | `compileProtectionProfile`: 保護profile（fieldごとにremove・固定文字列mask・block）を、compiled catalogに対して1回だけ検証し、そのcompiled policyに束縛する（registry）。`maxOutputBytes`（既定と上限は1 MiB） |
| `src/protect.ts`（新規） | `protectRead`: 投影（D1-01）→ profile → 最終schema検証 → UTF-8 bytes（上限つき）→ `ProtectedResponse`（contracts/11 §3。`copyBytes()`は防御コピー）。`protectedSchemaOf` |
| `src/utf8.ts`（新規） | UTF-8 encoder。pure packageの型環境には`TextEncoder`がないため、自前で書いた。上限で早期に打ち切る。`jsonUtf8Length`は、`JSON.stringify`の前に、escapeを含むUTF-8の長さを上限まで数える（PRレビューの指摘で追加） |
| `src/record.ts`（新規） | host由来のobjectを読む関数（plainなrecordと配列、accessorを呼ばない）。D1-01の`project.ts`から移した |
| `src/schema.ts` | `PropertySchema`にmaskの`const`を加えた。内部の`conforms`（最終schema検証）を加えた |
| core `describe.ts`・`contract.ts` | `ActionDescription.writableFields`（ADR-026。ADR-025への追加） |
| 参照ホスト | `config/ticket-read.profile.json`（規則なし）、`activateProtection`を追加した。200の本文は`copyBytes()`のbytesだけ。blockedと保護の失敗も404で、ログの`protection`に理由を出す |
| `scripts/extract-contract-types.mjs`、`packages/protector-json/test/contract.typetest.ts`、`tsconfig.typetest.json` | contracts/11 §3の`ProtectedResponse`・`ProtectionEvidence`・`ProtectionResult`を抜き出し、型の同一性を検査する（`pnpm run typecheck`） |
| `scripts/package-check.mjs`、`test/consumer/` | bundleのentryに保護の関数を加えた。consumerで、profileの適用と確定bytesを実行・型検査する |
| 試験 | `protect.test.mjs`（13件）、`internals.test.mjs`（2件）、`test/property/protection.property.test.mjs`（4件）、core 1件、参照ホスト1件 |
| ADR | ADR-026（proposed）を追加した。ADR-005・ADR-025に注記を加えた。一覧とREADMEを更新した |

## 2. 仕様（ADR-026）

**保護profile:** `{ profileId, revision, resourceType, action, mask?, rules: [{ field, effect }] }`。`compileProtectionProfile`は、次を検査する。違反は`INVALID_PROFILE`と`detail`で、部分的な有効化はしない。

| detail | 違反 |
|---|---|
| `shape` | 未知・欠落のキー、accessor、identifierでない`profileId`、正の安全な整数でない`revision`、配列でない`rules`（穴・追加propertyを含む）、未知のeffect |
| `options` | `maxOutputBytes`が1〜1 MiBの整数でない。未知のoption |
| `unknown_type_or_action` / `not_read` | 未登録、またはwriteのaction（compiled policyが偽造・複製でも`unknown_type_or_action`） |
| `field_not_disclosable` / `duplicate_field` | actionが開示し得ないfield（hardProhibited・属性名・未知）、同じfieldに2つ以上のrule |
| `mask_not_string` / `mask_writable` / `mask_text` | 数値・booleanのmask（removeにする）、writeのactionが受け付けるfieldのmask（書き戻しの誤操作）、maskの文字列がない・空・65文字以上・lone surrogate |

**`protectRead`の結果:**

| 結果 | 条件 |
|---|---|
| `error / INVALID_PROFILE` | `compileProtectionProfile`が返したものでない |
| `error / NOT_ALLOWED`・`BINDING_MISMATCH`・`INVALID_SOURCE` | 投影（D1-01）の失敗 |
| `error / PROFILE_MISMATCH` | decisionのtype・actionが、profileと異なる |
| `blocked / BLOCKED_FIELD` | 許可され、かつ存在するfieldにblockがある。応答全体を出さない |
| `error / OUTPUT_INVALID` | profileを適用した後のschemaに適合しない（構成上は起きない。多重防御） |
| `error / LIMIT_EXCEEDED` | UTF-8 bytesが上限を超える（切り詰めない）。`JSON.stringify`の前に数えて判定し、JSON textを作らない |
| `protected` | `ProtectedResponse`を返す。`copyBytes()`は毎回新しいcopy。responseとevidenceはfreezeする。evidenceの`outcome`は、remove・maskを適用したら`redact` |

- **serialize:** primitiveだけを持つ新しいnull-prototypeのobjectを`JSON.stringify`にかけ、自前のencoderでbytesにする。
  - `JSON.stringify`は`toJSON`をobjectとBigIntにだけ探し、このobjectにはprototypeがない。そのため、prototypeの汚染は届かない。
- **redact:** `@pinojs/redact`は採用しない案をADR-026に記録した（平坦DTOでは、固定文字列の置換で足りる）。

## 3. 検証

`pnpm test`: **182 tests / pass 182 / fail 0**（D1-01の159件に23件を加えた）。`pnpm run typecheck`に、contracts/11 §3との型試験が加わった。

| 受入 | 主な試験 |
|---|---|
| D03（参照共有） | `copyBytes()`は毎回別のarrayと別のbufferを返す。返したcopyを書き換えても、sourceの値・キー・idを変えても、次のcopyは同じ。responseとevidence（`detectorVersions`を含む）はfreezeされ、`copyBytes`を差し替えられない |
| D03（serializer） | `String.prototype`・`Number.prototype`・`Boolean.prototype`・`Object.prototype`に`toJSON`を加えても（hookが効いていることも確認）、確定bytesは同じ。valuesの`toJSON`キーは未知のfieldで、全体を拒否する |
| D03（確定bytes） | property: profileを適用した結果のbytesが、`JSON.stringify`とNodeのUTF-8 encoderの結果と1 byteも違わない。fatalの`TextDecoder`でdecodeでき、Ajvで`protectedSchemaOf`に適合する。文字列は、全code point（制御文字、U+2028/2029、U+10FFFF）を生成する |
| D03（検査後変更） | property: 確定した後に、sourceを空にして別の値を入れる・idを変える・copyを0で埋めても、bytesは変わらない |
| profileの適用 | 単体・property: blockedになるのは、blockのfieldが許可されて存在する場合だけ。maskは、許可されて存在するfieldだけを置き換える（未許可・不在のfieldを作らない）。removeはキーごと除く。evidenceの`redact`は、remove・maskを適用したときだけ |
| D01・D02（profileの後） | property: catalog外のキー、許可fieldの型違反は、どのprofileでも`INVALID_SOURCE`。未許可fieldの値は見ない |
| 上限 | 単体・property: 計測した長さちょうどの上限ならprotected、1小さければ`LIMIT_EXCEEDED`。多バイト・絵文字・escapeする文字を含む。既定の1 MiBを超える出力は拒否する。1 MiのNUL文字（escape後は約6 MiB）は、`JSON.stringify`を呼ばずに拒否する（`JSON.stringify`を差し替えて、呼出しを数えた） |
| profileの検証 | 単体: 全detailについて、違反の例と境界（mask 64文字はok、65文字はng）を確かめた。revokeしたProxyも`shape`で、例外は出ない |
| 内部 | `conforms`（最終schema検証）を、distから直接試験した。encoderは、platformのencoderとの差分を5,000件、境界（U+007F/0080/07FF/0800/FFFF/10000/10FFFF）、lone surrogate、上限で確かめた。`jsonUtf8Length`は、任意の平坦なrecord（lone surrogate・escapeする文字・整数・`-0`・booleanを含む）で`Buffer.byteLength(JSON.stringify(r))`と一致し、上限±3で境界ちょうどに拒否することを5,000件で確かめた |
| 型 | `ProtectedResponse`・`ProtectionEvidence`は、contracts/11 §3と同一。`ProtectionResult`は、reasonCodeを閉じた集合に狭めたもので、契約の型に代入できる |
| 参照ホスト | 200の本文は確定bytesそのもので、`content-length`も一致する。固定のheader以外は付かない。maskのprofileではagentに`[withheld]`が返り、employeeにはinternalNoteのキーもない。blockのprofileでは、agentは404（ログに`BLOCKED_FIELD`）、employeeは200。compileできないprofileは有効化を拒否する（`mask_writable`）。profileのないtenantは404（`no_policy`） |

property試験（既定2,000件）の生成の分布は、protected・blocked・redactのいずれも、件数の5〜10%以上であることを試験の中で確かめた。`AK_RUNS=20000`では約72秒、`AK_SEED=7`でも全件成功した。

## 4. 実tarball consumer（Q03）

`pnpm run package:check`: **ok**。

- **tarball:** protector-jsonは16ファイル、8,335 bytes。依存は変わらない（dependencyは0、peerはcore）。
- **consumer:**
  - F01〜F32のreadのallow 7件を、installしたprotector-jsonで投影・保護した。7件とも`protected`で、fatalのdecodeとJSON.parseができた。
  - internalNoteを許可されたcaseでは、maskが適用された。
  - 型検査では、`ProtectionResult`の絞り込み、`ProtectedResponse`、閉じたeffectの集合（`@ts-expect-error`）を確かめた。

| entry | 内容 | bytes | gzip | 予算（08 §2） |
|---|---|---:|---:|---:|
| protector-json | 投影、保護、両schema | 9,542 | 3,366 | — |
| json-protection-profile | core + provider-casl + protector-json | 93,219 | 19,717 | 100 KiB（暫定。DLP・enforcementを含めた累積の予算） |
| core-authz、authz-profile | （参考） | 63,791 / 83,850 | 10,004 / 16,901 | 20 KiB / 60 KiB（A1-06と同じ値） |

## 5. 試験が欠陥を検出すること

profile・protect・schema・encoder、coreの`writableFields`、参照ホストに、41通りの欠陥を1つずつ入れた。D1-01・D1-02の試験（property試験は300件）と参照ホストの試験を実行すると、**40通りで失敗した**。

| 区分 | 欠陥 |
|---|---|
| profileの検証（16通り） | 1 MiB超のoption、未知のoption、profileIdの形、revision 0、未知のキー、writeのactionのprofile、65文字以上のmask、ill-formedのmask、type fieldなら何でもruleにできる、ruleの重複、未知のeffect、数値のmask、writableのmask、maskの文字列なし、maskのschemaがconstでない、removeしたfieldがschemaに残る |
| `writableFields`（2通り） | 最初のwrite actionだけを見る、hardProhibitedを残す |
| protect（12通り） | 偽造のprotectionを別の理由で返す、profileのactionを照合しない、blockを無視する、blockをerrorにする、removeしない、maskしない、removeを`redact`に数えない、copyBytesが内部bufferを返す、responseをfreezeしない、evidenceをfreezeしない、serializeするobjectが`Object.prototype`を持つ |
| 最終schema検証（4通り） | constを見ない、未知のキーを見ない、整数の範囲を見ない、requiredを見ない |
| encoder（5通り） | 上限のoff-by-one、4 byteの先頭byte、surrogate pairを結合しない、2 byteの境界、lone low surrogateを通す |
| 参照ホスト（2通り） | 確定bytesでなく、parseし直したJSONに独自headerを付けて返す、blockedを200で返す |

**残る1通り:** 最終schema検証の呼出しを外しても、試験は失敗しなかった。protectReadは、構成上、schemaに適合するobjectしか作らないためである（等価な変更）。04 §2.5の「最終出力Schema検証」として、多重防御で残す。検証関数そのものは、上の4通りのとおり、直接の試験で検出される。

**最初の実行からの修正:** 最初の実行（44通り）では、3通りが検出されず、1通りはbuildできなかった。

- **自前のserializer:** `JSON.stringify`に置き換えても試験が通った。仕様を確かめると、`toJSON`はobjectとBigIntにだけ探され、null-prototypeのobjectとprimitiveの値には届かない。そこで、自前のserializerを取り下げて`JSON.stringify`に戻した。ADR-026もこれに合わせて直した。代わりに、「serializeするobjectが`Object.prototype`を持つ」欠陥を加え、prototypeの汚染の試験で検出されることを確かめた。
- **参照ホストの独自header:** 200の応答に、固定のheader以外が付かないことの試験を加えた。
- **buildできなかった1通り:** lone low surrogateの変異を、型が合う形に直した。
- **最終schema検証:** 上記のとおり、等価な変更として残した。

**PRレビューの指摘の後（`JSON.stringify`の前の計数）:** `jsonUtf8Length`と、その呼出しに、17通りの欠陥を入れた（計数の呼出しを外す、上限を2倍にする、`"`・`\\`・tabのescapeを数えない、`\u00XX`を5 byteにする、DELをescapeに数える、surrogate pairを6 byteにする、lone surrogate（high・low）を3 byteにする、長さによる即時の拒否を弱める、引用符・comma・colonを数えない、`false`を4 byteにする、`}`の分を空けない、最後の上限の確認を外す）。

- 最初の実行では、4通りが検出されなかった。
  - lone surrogateの2通り: 性質試験の文字の候補に、`\uD800`と`\uDFFF`を加えて検出した。
  - loopの中の`}`の確認: 最後の確認と、次のキーの上限つきの計数と重複していたので、削除した。代わりに、最後の確認を弱める欠陥が検出されることを確かめた。
- 再実行で、**16通りで失敗した**。
- 残る1通りは、長さによる即時の拒否（`s.length + 2 > max`）を`s.length > max`に弱める変更である。loopが同じ上限で打ち切るため、結果は変わらない（等価な変更）。巨大な文字列を走査せずに拒否するために残す。

## 6. 性能

使い捨てのscriptで計測した。

- **入力:** D1-01と同じ入力（agent、6 field許可、多バイト文字）に、priorityをremoveするprofileを適用した。確定bytesは10,274 bytes。
- **方法:** 2,000回のwarmupの後、20,000回の「`protectRead`と`copyBytes()`」を測った。2回実行した。

| 実行 | p50 | p95 | p99 | max |
|---|---:|---:|---:|---:|
| 1 | 0.0501 ms | 0.0573 ms | 0.0821 ms | 0.1360 ms |
| 2 | 0.0496 ms | 0.0552 ms | 0.0817 ms | 0.1431 ms |

投影だけ（D1-01、p95 0.015 ms）との差は、計数とserializeとencodeとcopyの分である。PRレビューの指摘で`JSON.stringify`の前の計数を加え、p95は約0.042 msから約0.056 msになった。08 §2の投影の予算（10 KiB、p95 2 ms）の中にある。開発機の値なので、本番環境へ一般化しない。DLPの時間は、まだ含まない（D2）。

## 7. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | `writableFields`は、ADR-025の差分への追加である | ADR-025・ADR-026（ともにproposed）の採否と合わせて、POが決める |
| 2 | write DTOの検証（別schema、未知・禁止fieldは全体拒否） | D1-03（D04）。`describeAction(..., 'update')`と`record.ts`の読み方を使う |
| 3 | 「返却直前の最終チェック」（epoch・version・sessionの再照合、03 §2）は、確定bytesの後でホストが行う | E1（PEP）。`ProtectedResponse`を作った後、送る前に照合し、変わっていたら破棄する |
| 4 | blocked・保護の失敗の件数は、利用者から見えない（404） | E1-03の指標。ADR-018の`protection_blocked`に、`BLOCKED_FIELD`と`LIMIT_EXCEEDED`を数える |
| 5 | DLPの結果（`detectorVersions`、`findingCount`、redactの範囲）は、まだ常に空・0である | D2。DLPは、確定bytesの元になる文字列を検査し、その後にbytesを確定する順にする（04 §2.5「DLP検査後の元object変更を避ける」） |
| 6 | 参照ホストの既定profileは規則なし。tenantごとのprofileの保存・改訂・digestは扱っていない | I1-06（PAP）でpolicyと同じ手順（ADR-024）にするか、を決める |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 8. 依存差分

外部依存の追加はない。lockfileの差分もない。protector-jsonのruntimeの依存は0のままである。

## 9. 安全上の残余リスク・未検証

- **同一プロセスのcodeは信頼する前提:** global `JSON`や`Uint8Array.prototype.slice`の差し替えは防がない（04 §2「信頼されないJSコードは同一プロセスへ入れない」）。prototypeに`toJSON`を加える汚染は、試験で防げることを確かめた。
- **maskが示すもの:** maskは、許可され、かつ存在するfieldだけに付く。そのため、maskされた値があることから、「そのfieldが許可されていて、値がある」ことは分かる（04 §2の「placeholderで存在を示さない」は、未許可fieldについての規則で、こちらには当たらない）。
- **識別用途のID:** writeのfieldのmaskは拒否する。しかし、catalogには「識別子」の印がないため、writeのfieldでない`id`のmaskは拒否できない。`id`をmaskするかどうかは、profileを書く管理者の判断になる（ADR-026）。
- **evidenceはホスト内部のもの:** `redact`かどうかを、利用者へ返さない。
- **ADR-026はproposed:** 採否はPOが決める。
