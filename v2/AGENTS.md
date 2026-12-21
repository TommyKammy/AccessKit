# AGENTS.md — AccessKit v2 Engineering & Security Rules

This file is the authoritative instruction set for all AI coding agents (Claude Code, Codex, Gemini, etc.) and human contributors working in this repository.
**Security invariants and boundary rules in this file override convenience, brevity, and refactoring preferences.**

If a requested change conflicts with any invariant below, **stop and ask for an explicit ADR update** rather than weakening checks or adding bypasses.

---

## 1. Project Identity & Scope

* **Goal**: A lightweight, embedded security platform that combines mature OSS (TypeBox, CASL, `jose`, Microsoft Presidio, OpenTelemetry, Hono, MCP SDK) under a single `ResourceContract` to enforce authorization, data protection, and security controls across HTTP APIs and MCP tools.
* **Runtime baseline**: **Node.js 22 LTS** (`>=22.12.0`), **pnpm 12.23.0**, ESM (`"type": "module"`, `NodeNext`). Core packages MUST stay Web-Standard / Edge-compatible (Cloudflare Workers compatible).
* **Active Design Docs**:
  * Architecture & Go/No-Go criteria: `docs/adr/ADR-001-why-accesskit-v2-over-raw-casl.md`
  * Performance tuning pause: `docs/adr/ADR-002-pause-performance-tuning.md`. Defer extra tuning and diagnostic retries. Keep all verification requirements, G3 thresholds, and prior verdicts intact.
  * Upstream integration under AccessKit ADR-061: `docs/plan/upstream-integration.md`. The PO accepted isolated coexistence and synthetic reference comparisons. V2-02 cleared the npm review. Pin external versions, keep the 14-day minimum age, and review the separate tarball consumer lock before replacement (docs/measurements/2026-12-20-v2-02.md).
  * Threat Model & Failure Modes: `docs/security/THREAT_MODEL.md`
  * Review & decision context: `docs/background/v2-review-and-decision-background.md`
  * Option D delivery plan and acceptance evidence: `docs/plan/option-d.md`
  * Integration boundary and verification record: `../docs/adr/ADR-061-staged-v2-integration.md` and `../docs/measurements/V2-03-workspace.md`. Apply `../AGENTS.md` to shared files. Run the commands below from `v2/`. Never import or load the root product, its dependencies or its build output.
  * **Option D** keeps the v2 contract and five-package DAG. Carry over v0.1 guarantees and independent test expectations, record their origin, and verify them against v2. Keep v0.1 code out of the runtime dependency graph. **Do NOT reintroduce v0.1 constraints** (Flat-DTO-only, DB trigger `epoch` on reads, Node 26+ requirement).

---

## 2. Repository Map & Strict 5-Package DAG

All production library code lives in `packages/*`. Dependencies MUST form a strict one-way DAG enforced by `scripts/check-boundaries.ts`.

| Package | Allowed Workspace Deps | Allowed Runtime Externals | Type-Only Externals (NO runtime import) | Responsibility |
|---|---|---|---|---|
| `packages/contract` (`@accesskit/contract`) | *(none)* | `@sinclair/typebox`, `jose` | *(none)* | `ResourceContract` (`x-ak` meta), frozen `SecurityContext`, JWT verification (`JwtContextFactory`), `Result<T, SecurityError>` |
| `packages/authz-casl` (`@accesskit/authz-casl`) | `@accesskit/contract` | `@casl/ability`, `@casl/ability/extra` | `@sinclair/typebox` | `principal ∩ actor` dual-evaluation delegation, Fail-closed CASL AST → PostgreSQL `WHERE` compiler, `ProtectionDirective` |
| `packages/protect` (`@accesskit/protect`) | `@accesskit/contract`, `@accesskit/authz-casl` | *(none)* | `@sinclair/typebox` | Depth-2 + array allowlist projection, structured masks, conditional Presidio DLP router, `SealedJsonBytes` sealing |
| `packages/enforce` (`@accesskit/enforce`) | `@accesskit/contract`, `@accesskit/authz-casl`, `@accesskit/protect` | `@sinclair/typebox/value`, `@opentelemetry/api` | `hono`, `pg` | `enforceList`, `enforceRead`, `enforceWrite`, `PgAuditOutboxSink`, non-sensitive OTel telemetry, `ShadowModeWrapper`, Hono adapter |
| `packages/adapter-mcp` (`@accesskit/adapter-mcp`) | `@accesskit/contract`, `@accesskit/protect`, `@accesskit/enforce` | `@modelcontextprotocol/sdk/*`, `@sinclair/typebox/value` | `@sinclair/typebox`, `@modelcontextprotocol/sdk/*` | MCP tool registration (`tools/list`, `tools/call`), `channel='mcp'` lock, delegation gate, `EnforceResult` enforcement |

Reference apps and gates (never imported by `packages/*`):
* `examples/baseline-casl/`: CASL and helpers with shared JWT verification for the Week 6 HTTP comparison.
* `examples/v2-mvp/`: Canonical 3 HTTP APIs + 1 MCP tool reference implementation.
* `test/gate/`: Contract-driven negative gates and single-source propagation gates.
* `scripts/`: `check-boundaries.ts`, `bench-baseline.ts`, `week6-go-nogo.ts`.

---

## 3. Non-Negotiable Security Invariants

Never relax, bypass, or mock away any of the following invariants in production code:

1. **`SealedJsonBytes` Integrity (No Re-Parse / No Forgery)**
   * Protected output MUST cross enforcement boundaries only as branded `SealedJsonBytes` (`Uint8Array`).
   * **NEVER** export `sealJsonBytes` from `packages/protect/src/index.ts`. It lives exclusively in `@accesskit/protect/testing` and is banned in all `packages/*/src/**`.
   * HTTP adapters (`sendEnforcedResponse`) MUST write `SealedJsonBytes` directly to `Response` with `cache-control: no-store` without `JSON.parse` / `JSON.stringify`.
   * Only transport boundaries that require strings (e.g., MCP `content[].text`) or non-mutating `ShadowModeWrapper` key inspection may call `decodeSealedJsonUtf8()`.

2. **Single-Source Contract & Metadata Stripping**
   * Every leaf field in a `ResourceContract` MUST carry `akField(..., { sensitivity, ... })`. Unclassified leaves MUST fail at startup (`compileSchemaIndex`).
   * Enforce MVP structural ceiling: **max nesting depth 2 + arrays**.
   * Any schema exposed externally (MCP `tools/list`, OpenAPI) MUST pass through `stripAkMeta()` so `x-ak` / `RESTRICTED` hints never leak.
   * All PATCH and MCP input schemas MUST set `additionalProperties: false`.

3. **Server-Locked `channel` & Asymmetric JWT Only**
   * `channel` (`'http' | 'mcp' | 'batch' | 'export'`) MUST be injected by the server-side adapter (`createHonoAuthMiddleware` → `'http'`, `AccessKitMcpAdapter` → `'mcp'`). **NEVER** read `channel` from headers, query params, or tool arguments.
   * `JwtContextFactory` MUST allow asymmetric JWS algorithms only (`RS256`, `ES256`, `EdDSA`). Never allow `HS256` or `none`.
   * `SecurityContext` MUST be deeply frozen (`freezeSecurityContext`) on creation.

4. **Monotonic Delegation (`principal ∩ actor`)**
   * When `ctx.actor` is present, ALWAYS evaluate both `principalAbility` and `effectiveAbility` (dual evaluation AND / intersection). A delegated call MUST NEVER exceed `principal`'s standalone authority.
   * Empty `actor.allowedRoles` or `actor.allowedScopes` means **deny all**, never "unrestricted".
   * Reject nested delegation (`act.act`) fail-closed.
   * MCP adapter defaults to `requireDelegation: true`; tool handlers MUST return `Promise<EnforceResult>`.

5. **SQL Compiler Fail-Closed & 3VL Safety**
   * `compileAbilitiesToPgWhere` MUST prepend `(${alias}${tenantColumn} = $N)` unconditionally.
   * Only contract-mapped top-level columns matching `/^[a-z_][a-z0-9_]*$/` are allowed.
   * Row-level `cannot` MUST wrap predicates in `NOT COALESCE(..., FALSE)`; `$ne` MUST compile to `IS DISTINCT FROM`; field-scoped `cannot` MUST NOT collapse row visibility to `FALSE`.
   * Any unsupported operator (`$regex`, `$where`, `$elemMatch`, etc.), unconditional `can`, prototype key (`__proto__`, `constructor`, `prototype`), or AST depth > 4 MUST return `err('AUTHZ_DENIED')` (never throw unhandled).

6. **Conditional DLP: Zero Provider Calls for Privileged HTTP, Strict Fail-Closed on Outage**
   * When `directive.runDlpOnFreeText === false` (e.g., direct `manager` HTTP with `pii:read_raw`), `JsonProtector` MUST make **0 calls** to `DlpProvider`.
   * When DLP is required (`agent`, `mcp`, or `forceDlpOnFreeText: true`), any missing provider, HTTP error, malformed JSON, abort, or timeout (default 300ms) MUST return `err('DLP_UNAVAILABLE', 503)` with **0 bytes of raw text returned**.
   * `protectList` MUST reject `entries.length > maxItemsPerCall` fail-closed (`protect.list.blast_radius_exceeded`).

7. **Atomic Write + Audit Separation**
   * `enforceWrite` MUST execute `loadForUpdate → authorizeWriteFields → version check → applyPatch → authorizeRead + protectRead → auditSink.record(..., tx)` inside a single DB transaction.
   * DLP 503 or `audit_outbox` failure MUST **ROLLBACK** the business write.
   * Field-level `deny` during `enforceWrite` MUST **COMMIT** the `deny` audit record without mutating the business row.
   * **Audit vs. Telemetry split**: `principal_id`, `actor_id`, and `resource_id` go ONLY to `audit_outbox`. OpenTelemetry spans/metrics and HTTP/MCP error responses MUST NEVER contain PII, raw values, subject IDs, or internal `reasonTag` strings (in client responses).

8. **Supply Chain Hygiene**
   * NEVER run dependency lifecycle scripts. Always install with `--ignore-scripts` (`.npmrc` enforces `ignore-scripts=true`).
   * Do not add new third-party dependencies to `packages/*` without updating `POLICIES` in `scripts/check-boundaries.ts` and justifying why an existing stack OSS cannot cover it.

---

## 4. Coding & Boundary Rules (Enforced by CI)

* **No Node APIs in `packages/*`**: Do NOT import `node:*` or bare Node built-ins (`fs`, `crypto`, `buffer`, `http`, etc.), and do NOT reference `Buffer`, `process`, `__dirname`, `__filename`, `require`, `module`, `exports`, or `global` in `packages/*/src/**`. Use Web Standard APIs (`Uint8Array`, `TextEncoder`, `TextDecoder`, `crypto.randomUUID()`, `fetch`, `AbortSignal`, `performance.now()`).
* **Type-only optional peers**: In `packages/enforce/src/**`, `hono` and `pg` MUST be imported with `import type` only (`verbatimModuleSyntax: true`).
* **No wildcard barrel exports**: In every `packages/*/src/index.ts`, use explicit named `export { ... }` / `export type { ... }`. `export * from '...'` is forbidden.
* **No internal subpath digging**: Cross-package imports in `packages/*/src/**` MUST target package roots only.
* **No circular imports**: Neither package-level nor intra-package file-level cycles are permitted.
* **ESM `.js` extensions**: Always use `.js` extensions on relative imports in TypeScript source files (`import { ok } from './result.js'`).
* **Error handling**: Security/validation/authz/DLP/audit failures MUST return `Result<T, SecurityError>` via `ok(...)` / `err(...)`, not untyped exceptions.

---

## 5. Mandatory Verification Workflow

Use a disposable PostgreSQL instance for live tests, gates and benchmarks. Both benchmark scripts reset ticket data and truncate `audit_outbox`. Use a dedicated Compose project and stop if startup fails. PostgreSQL data lives on tmpfs and disappears on stop. Keep the Compose marker exclusive to disposable clusters. All DB tests and measurements must use `openDisposablePool` and local Presidio endpoints.

```bash
# Fast offline gate (Required for EVERY change)
pnpm run typecheck
AK_SEED=20261220 AK_RUNS=500 pnpm run test:unit

# Distribution gate (requires a registry or cached dependencies)
pnpm run package:check

# Isolated service gates. Archive prior startup evidence before rerunning.
python3 -B -m unittest discover -s test/scripts -p 'test_*.py'
pnpm run test:startup:matrix
AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000 pnpm exec tsx scripts/with-fixtures.ts test:live test:gate

# Formal measurement only when resumed under v2 ADR-002
# AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000 pnpm exec tsx scripts/with-fixtures.ts bench:d12 bench:baseline gate:week6
```

The runner creates a unique Compose project and temporary credentials, discovers its loopback bindings, rejects an unmarked cluster and tears down its own resources. Never point it at a host DB. Keep raw measurements local. The candidate includes `../.github/workflows/accesskit-v2.yml`. Stage it alongside `v2/`.

Apply ADR-001 to the same candidate and dependency lock across checks. Record actual service use, skipped checks, counts, and independent review results. The current Week 6 script covers only part of the decision. A known failure means NO-GO. Missing required evidence with no known failure means INCOMPLETE. GO requires all prerequisites and G1–G5. Host observation, dual enforcement, cutover and publication have separate owner decisions.
