# ADR-022 | 検証できない入力のerrorには最小のerror evidenceを返す

- Status: accepted（A1-03、2026-12-03 PO決定）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: contracts/11 §1（`AuthorizationDecision`、`DecisionEvidence`）、ADR-013（判定優先順位）

## Context

contracts/11 §1の`AuthorizationDecision`は、どの判定にも完全な`DecisionEvidence`を付ける型である。その全項目（`principalId`、`principalKind`、`policyRef`等）が必須になっている。一方、同じ節の注記には次のように書かれている。

- 不正な入力でidentityやpolicy refを検証できないときは、完全なevidenceを捏造しない。
- 公開入口は、最小のerror evidenceを別に返す契約にする。

ただし、その型は定義されていなかった。A1-03で`authorize`を実装すると、§1.2の順位1（requestの形・上限）と順位2（compiled policyの整合）で失敗したとき、型を満たすには検証していない値（または`principalKind`の架空の値）を入れるしかないことが分かった。順位2では、`compilePolicy`が返していない（偽造・複製した）`CompiledPolicy`の`policyRef`も信用できない。

## Decision

- `AuthorizationDecision`に3つ目のメンバーを加える（契約の型の差分）。

  ```ts
  export type AuthorizationDecision =
    | { outcome: 'allow'; fields: readonly string[]; evidence: DecisionEvidence }
    | { outcome: 'deny' | 'error'; reasonCode: ReasonCode; evidence: DecisionEvidence }
    | { outcome: 'error'; reasonCode: ErrorEvidence['reasonCode']; evidence: ErrorEvidence };

  export interface ErrorEvidence {
    outcome: 'error';
    reasonCode: 'INVALID_INPUT' | 'LIMIT_EXCEEDED' | 'INVALID_POLICY' | 'UNSUPPORTED';
    policyRef?: PolicyRef;
    catalogRef?: CatalogRef;
    providerVersion?: string;
  }
  ```

- `ErrorEvidence`を使うのは、requestと`CompiledPolicy`の両方を検証し終える前のerrorだけとする。
  - 順位1でrequestが不正なとき。
  - 順位2で`CompiledPolicy`が`compilePolicy`の返したものでないとき。
- `ErrorEvidence`にはrequest由来の値を入れない。refとprovider versionは、`CompiledPolicy`が本物（`compilePolicy`の返したobject）のときだけ、その値を入れる。
- それ以外の判定には、従来どおり完全な`DecisionEvidence`を付ける。順位2のprovider不一致、順位3以降のerrorも含む。
- `DecisionEvidence`、`ReasonCode`、`authorize`の引数は変えない。

## Alternatives

- `DecisionEvidence`のrequest由来の項目を任意（optional）にする: 型は1つで済むが、allowやdenyの証跡でもそれらの項目が型の上で必須でなくなり、ホストの監査記録が欠けても型検査で気付けない。却下。
- 検証できなかった値を空文字列などの番兵値で埋める: `principalKind`には番兵値がなく、どちらかの種別を捏造することになる。却下。

## Security invariants

- INV-14（証跡に未検証の値・原文を含めない）。不正なrequestの値は、ErrorEvidenceにも、どのログ用の値にも入らない。
- INV-01。どのerrorもallowにならない。

## Compatibility

- 公開型の差分。ホストはevidenceを読む前に、`'principalId' in decision.evidence`などで3つ目のメンバーを判別する必要がある。
- 契約の他の型は変えない。`packages/core/test/contract.typetest.ts`は、この差分がADRに書いた形と完全に一致することを検査する。それ以外の型がcontracts/11 §1と同一であることも、引き続き検査する。
- semanticsVersionは変えない（判定と優先順位は不変で、証跡の形だけの変更）。

## Verification evidence

A1-03（`docs/measurements/A1-03-authorize.md`）:

- 順位1の不正request 50種で、evidenceのキーが`outcome`・`reasonCode`・ref類だけであることを確認した。
- 偽造`CompiledPolicy` 8種で、refを含まないことを確認した。

## Rollback

番兵値の方式に戻すことはしない（捏造になる）。完全なevidenceだけに戻すなら、順位1・2のerrorを例外（throw）にする必要があり、「authorizeは例外を投げない」性質を失う。
