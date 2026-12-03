# ADR-015 | compilePolicyとauthorizeを分離する

- Status: accepted（G0-05 D2、2026-12-03 PO決定）
- Date: 2026-12-03
- Owner: PO（G0-05 D9。体制ができたら見直す）

## Context

v0.1の`AuthorizationRequest`は毎回`PolicyDefinition`全体を受け取り、08は「入力検証込みp95 1ms」を目標にしていた。256 rulesのschema・semantic検証とCASL変換を毎回行うと目標と両立しにくく、後からキャッシュを入れるとAPIが変わる。

## Decision

- `compilePolicy(policy, policyRef, catalog, catalogRef, provider) → CompileResult`と`authorize(compiled, request) → AuthorizationDecision`に分ける（contracts/11 §1）。`planAccess`も`CompiledPolicy`を受け取る。
- `CompiledPolicy`は不変で、actor属性に依存しない。policy digest・catalog digest・provider versionの組をキーに上限付きでキャッシュしてよい。判定結果のキャッシュはI1で引き続き禁止（03 §3）。
- compileは部分成功しない。失敗は`INVALID_POLICY`/`UNSUPPORTED`/`LIMIT_EXCEEDED`と`stage`を返す。
- 性能目標はhot path（compile済み評価）とcompileを別に測る（08 §2）。

## Alternatives

- 現行のまま内部で暗黙キャッシュ: キャッシュキーとdigest照合が隠れ、別policyの取り違えを検証しにくい。却下。

## Security invariants

INV-18（不変revision）、INV-19（決定性）。compiled policyはtenantIdに束縛され、別tenantのrequestにはTENANT_MISMATCH。

## Compatibility

v0.1の`AuthorizationRequest.policy/policyRef`を削除。実装前のため影響なし。

## Verification evidence

policy-invalid-cases全件（compile時に拒否）、authorization-cases全件（compile済み評価）。A12、08の性能計測。

## Rollback

`authorize(policy, request)`の便利関数を別entryで提供することは可（内部でcompileする）。
