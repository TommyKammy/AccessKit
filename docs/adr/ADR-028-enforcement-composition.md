# ADR-028 | Enforcementは、ホストのcallbackを04 §4の順に合成し、配送できるのは確定bytesだけにする

- Status: accepted（DOC-01、2026-12-05 PO決定。根拠: E1-01の単体・性質試験・実tarball consumer・参照ホスト・欠陥注入、E1-04 Gate）
- 経緯: proposed（E1-01、2026-12-04。採否はPO）
- Date: 2026-12-04
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 04 §4（Enforcement SDKの処理順序）、03 §2（STALE_CONTEXTの再試行、返却直前の最終チェック）、03 §4（更新）、01 §5（`@accesskit/enforcement`）、ADR-023（allow以外は同じ404）、ADR-025（投影の束縛）、ADR-026（確定bytes）、ADR-027（write DTOの検証）

## Context

04 §4は、Enforcementの処理順序を次のように定める。

- 認可 → 入力検証 → ホストのreadまたはguarded command → 出力fieldの投影 → 出力の変換 → serializeと最終チェック → 確定したresponseだけを配送。
- 業務commitの後の出力検査が失敗しても、commitを取り消せたとは扱わない。結果本文は再認可する。

受け入れ E01（検査と配送の同一性）は、「保護済みbytes以外を返さない」ことを求める。

D1までで、部品はそろった。`authorize`（core）、`protectRead`（D1-02、確定bytes）、`validateWrite`（D1-03）である。しかし、これらを正しい順で、正しい入力で呼ぶことは、ホストに任されている。I0の参照ホストは手で合成していた。そのため、次の誤りを型や構成で防げない。

- 判定に使った行と、投影に使った行が違う（判定の後に読み直す、間にawaitが入る）。
- allowでないのに、または保護に失敗したのに、何かを返す。保護の前のDTOや、parseした入力を返す。
- 検証していない入力を、更新に渡す。検証に失敗した後で、commitを呼ぶ。
- STALE_CONTEXTで、何度も再試行する。古いsnapshotのまま答える。
- commitの例外を「commitしなかった」と扱う。commitの後の応答を、writeの判定のまま返す。

D1-02の記録（引継ぎ#3）は、「返却直前の最終チェック」の位置をE1に引き継いだ。D1-03の記録（引継ぎ#1、#5）は、writeでは`validateWrite`の`changes`だけを更新に渡すこと、応答の規則をE1-01に引き継いだ。

## Decision

### package

`@accesskit/enforcement`（01 §5）を新設する。

- runtimeの依存は0。`@accesskit/core`と`@accesskit/protector-json`をpeerにする。どちらも、module stateのregistry（`CompiledPolicy`、`CompiledProtection`）を持つため、1つのinstanceを共有する。
- providerはimportしない（01 §5「直接CASL importしない」）。
- pure（DOMもNodeの型もない）。AbortSignalとdeadlineはE1-02で扱う。

### `enforceRead(plan)`

```ts
enforceRead({ compiled, protection, resourceId, principal, expectedAccessEpoch, load, refreshPrincipal?, finalCheck? })
  : Promise<{ status: 'deliver'; response: ProtectedResponse; staleRetry } |
            { status: 'refused'; stage: 'load' | 'authorize' | 'protect' | 'final_check'; reasonCode; staleRetry }>
```

次の順に処理する。

| 順 | 段階 | 内容 |
|---|---|---|
| 1 | load | ホストが行を1回だけ読む。判定に使うsnapshotと、同じ行のfield値を返す。行がなければ`NOT_FOUND`。要求したtype・idでない、形が違う場合は`RESOURCE_MISMATCH` |
| 2 | authorize | protectionのactionで判定する。STALE_CONTEXTなら、ホストが更新したprincipalで1回だけ判定し直す（03 §2）。allowでなければ、coreのreasonCode |
| 3 | protect | `protectRead`で投影・profile・確定bytes。失敗はprotector-jsonのreasonCode |
| 4 | final_check | ホストの返却直前の再照合（03 §2）。`true`以外は`FINAL_CHECK_FAILED`。確定bytesは変えられず、出さないことだけを決められる |
| 5 | deliver | `ProtectedResponse`だけ |

- **判定と`protectRead`は、awaitを挟まない1つの同期の処理で行う。** そのため、bytesは、判定と同じ状態の行から作られる。STALE_CONTEXTの再試行では、awaitするのはprincipalの更新だけである。判定とprotectReadは、その後に改めて同期の処理として行う。
- protectionが、resource typeとactionを決める。readの型とactionを、ホストが別に指定することはない。
- 拒否した段階より後のcallbackは呼ばない。

### `enforceWrite(plan)`

```ts
enforceWrite({ compiled, resourceType, action, resourceId, principal, expectedAccessEpoch, input, load, refreshPrincipal?, commit, respond? })
```

| 順 | 段階 | 内容 |
|---|---|---|
| 1 | load | 変更前のsnapshotを1回読む |
| 2 | authorize | writeのactionで判定する（STALE_CONTEXTは1回だけ再試行） |
| 3 | validate | `validateWrite`（判定と同じ同期の処理）。未知・禁止・型違反は、入力全体を拒否する |
| 4 | commit | ホストのguarded commandに、検証済みの`changes`と`target`（resource version、action）だけを渡す。ホストは、transaction内で、epoch・version・権限を再検証する。そのうえで、変更・operation result・監査outboxを同時に確定するか、拒否する（03 §4） |
| 5 | response（任意） | commitした後のresourceを、readのprofileのactionで再認可し（04 §4「結果本文は再認可する」）、`protectRead`で封印する。最後に、最終チェックを行う |

結果は次の4つである。

- `refused`: commitは呼んでいない。
- `rejected`: ホストが拒否した（競合、業務規則）。何もcommitしていない。
- `commit_unknown`: commitが例外を投げたか、未知の結果を返した。commitしたかは分からないため、ホストはoperation resultを照会する。
- `committed`: commitした。応答が封印できれば`response`を持つ。できなければ、`responseRefused`に段階と理由を持つ。commitは取り消さない（04 §4）。

commitしたかは、commitの結果の`status`だけで決める。`status`が`committed`なら、その後の失敗（`after`や応答のplanを読むときの例外を含む）は、`committed`の`responseRefused`になる。

### 結果の規則

- 例外は投げない。ホストのcallbackやplanが投げた例外は、その段階の`HOST_ERROR`になる。
- 結果はfreezeする。拒否の結果は、段階・理由・`staleRetry`だけを持ち、値を持たない。
- 配送できるのは`ProtectedResponse`（`copyBytes()`）だけである。
- 合成の理由コードは、`ENFORCEMENT_REASON_CODES`（`NOT_FOUND`、`RESOURCE_MISMATCH`、`FINAL_CHECK_FAILED`、`HOST_ERROR`）である。それ以外は、core・protector-jsonの閉じたコードをそのまま使う。

### HTTPへの対応（ホストの規約）

HTTPのstatusはホストが決める。参照ホストでは、ADR-023に従って次のようにした。

- `deliver` → 200で、本文は確定bytesだけ。
- `refused` → 404。ただし、行が分かる前のload中のhost error（`load / HOST_ERROR`）だけは500にする（存在を示さない）。
- 段階・理由・`staleRetry`・保護の結果は、ホストのログに出す。

writeの応答の規則は、参照ホストにwriteのrouteを加えるとき（I1）に決める。

### このIssueで扱わないこと

- 世代、AbortSignal、deadline、遅れて届いた結果の破棄、再入の防止（E1-02）。
- 監査のevidence、MetricsPort（ADR-018）への送出（E1-03）。結果に、decisionのevidenceは含めていない。
- 入力のbyte上限とJSON parse（ホストの境界、G1のgateway）。
- DLP（D2）。04 §4の入力DLP・出力DLPの位置は、D2で`decideAndSeal`の前後に加える。

## Alternatives

- **同期のAPI（ホストが先にすべて読み、値を渡す）:** DBの読込みも、最終チェックも、非同期になり得る。ホストが判定の前に読む形でも、最終チェックの位置をSDKが持てなくなる。却下。
- **snapshotとfield値を、別のcallbackで読む:** 判定の後に読み直すことになる。同じ行への束縛（ADR-025）が崩れる。却下。
- **合成をprotector-jsonに入れる:** protector-jsonはデータの保護だけを扱う。01 §5は、enforcementを別のpackageにしている。却下。
- **結果にdecisionやDTOを含める:** 配送してよいものと、してはいけないものが、同じ結果に並ぶ。ホストが誤って返し得る。evidenceはE1-03で、原文・ID・属性値なしの形として設計する。却下。
- **commitの例外を`rejected`として扱う:** commitしたかもしれないものを、しなかったと報告することになる（04 §4）。却下。
- **STALE_CONTEXTを、ホストの再試行に任せる:** 03 §2の「原則1回まで」を、ホストごとに実装することになる。却下。

## Security invariants

- E01、INV-10: 配送するのは、判定と同じ状態の行から作った確定bytesだけ。最終チェックやcommitの後のcallbackは、bytesを変えられない。
- INV-08: commitは、writeの判定で検証した`changes`だけを受け取る。readの許可で書くことも、writeの許可で読むこともない（応答は再認可する）。
- INV-01: どの段階の失敗・例外も、配送やcommitにならない。

脅威はS10（検査した内容と配送内容の食い違い）とS08の一部。

## Compatibility

- contracts/11の型は変えない。`@accesskit/enforcement`を加える。
- 参照ホストは、GETを`enforceRead`に置き換えた。ログのfieldは、`outcome`を`result`・`stage`に替えた（I0の記録との差分）。
- E1-02は、planにAbortSignal・deadline・世代を加え、各段階の前後で検査する。E1-03は、各段階の結果から、監査evidenceと指標を出す。

## Verification evidence

E1-01（`docs/measurements/E1-01-enforcement-composition.md`）:

- 単体試験。
- 性質試験（E01）。合成の順序の独立のモデルと比べ、ホストの振舞い（行なし、別の行、例外、stale、更新、commitの拒否・例外、最終チェックの失敗・行の変更）をランダムに生成する。
- 実tarballのconsumerと型。
- 参照ホスト。
- 欠陥注入。

## Rollback

- `@accesskit/enforcement`を使わない場合は、ホストが部品を手で合成する（I0の形）。順序の保証は、ホストのcodeの検査に戻る。
- 結果の形を変える場合（例: evidenceを加える）は、E1-03のADRで扱う。
