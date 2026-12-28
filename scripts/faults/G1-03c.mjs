// G1-03c (docs/measurements/G1-03c-facade.md): faults in the Gateway's route mark and metrics hook
// (ADR-060 §2, §6), @accesskit-js/gateway/facade (readRoute's answer table, the required final check, upstreamLoad's
// planAccess before the call, fixedRoute; §3, §5), the reference host's Gateway routes and upstream type
// (§5, §7; G04, G05), and the boundary rule on the mark's importers. The packages are TypeScript: the
// first stage builds them, and `after` builds the restored sources. --test-timeout makes a fault that
// leaves a request waiting fail in seconds.

const GW = "packages/gateway/src/index.ts";
const MARK = "packages/gateway/src/mark.ts";
const READ = "packages/gateway/src/facade/read.ts";
const FIXED = "packages/gateway/src/facade/fixed.ts";
const HOST = "examples/reference-host/test/fixture-host.mjs";
const UPSTREAM = "examples/reference-host/src/upstream.mjs";
const BOUNDARIES = "scripts/check-boundaries.mjs";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/gateway"] };
const test = (name, ...files) => ({ name, argv: ["node", "--test", "--test-timeout=30000", ...files] });

export default {
  id: "G1-03c",
  record: "docs/measurements/G1-03c-facade.md",
  stages: [
    build,
    test("mark.test", "packages/gateway/test/mark.test.mjs"),
    test("facade.test", "packages/gateway/test/facade-read.test.mjs"),
    test("host.test", "examples/reference-host/test/upstream.test.mjs", "examples/reference-host/test/gateway.test.mjs", "examples/reference-host/test/dlp.test.mjs", "examples/reference-host/test/shadow.test.mjs"),
    test("boundaries.test", "test/scripts/check-boundaries.test.mjs"),
  ],
  after: [build],
  faults: [
    // The Gateway: the mark (§2)
    { name: "印のないrouteを受ける", edits: [{ file: GW, find: "    if (!isMarked(r)) throw new TypeError('a route must be built by @accesskit-js/gateway/facade');\n", replace: "" }] },
    { name: "markRouteが複製せず元のrouteに印を付ける", edits: [{ file: MARK, find: "  marked.add(frozen);\n  return frozen;", replace: "  void frozen;\n  marked.add(route);\n  return route;" }] },
    { name: "markRouteが知らない項目を通す", edits: [{ file: MARK, find: "  for (const key of Object.keys(route)) if (!ROUTE_KEYS.includes(key)) throw new TypeError(`markRoute: ${key} is not a route field`);\n", replace: "" }] },
    // The Gateway: the metrics hook (§6)
    { name: "答えを数えない", edits: [{ file: GW, find: "      const r: unknown = metrics.increment('gateway_answer', Object.freeze({ route, status: String(response.status) }));", replace: "      const r: unknown = undefined;" }] },
    { name: "routeの名を数えた値に入れない", edits: [{ file: GW, find: "metrics.increment('gateway_answer', Object.freeze({ route, status: String(response.status) }))", replace: "metrics.increment('gateway_answer', Object.freeze({ route: UNMATCHED_ROUTE, status: String(response.status) }))" }] },
    { name: "405をそのpathのrouteで数える", edits: [{ file: GW, find: "      if (allowed.length === 0) return failure(404, correlationId);\n", replace: "      if (allowed.length === 0) return failure(404, correlationId);\n      matched(routes.find((r) => matchParts(r.parts, segments) !== null)!.name);\n" }] },
    { name: "観測の口の例外が答えを壊す", edits: [{ file: GW, find: "    } catch {\n      // the port never changes an answer\n    }\n    return response;", replace: "    } finally {\n      // the port never changes an answer\n    }\n    return response;" }] },
    { name: "metricsの形を確かめない", edits: [{ file: GW, find: "  if (metrics !== undefined && (typeof metrics !== 'object' || metrics === null || !isFn(metrics.increment))) {\n    throw new TypeError('metrics must be { increment(name, labels) }');\n  }\n", replace: "" }] },
    // The facade: readRoute's composition and answer table (§3)
    { name: "readRouteに印を付けない", edits: [{ file: READ, find: "  return protectedRoute<P>({ method: 'GET', path, handle });", replace: "  return Object.freeze({ method: 'GET' as const, path, handle });" }] },
    { name: "最終の検査をenforceReadに渡さない", edits: [{ file: READ, find: "      finalCheck: setup.finalCheck,\n    });", replace: "    });" }] },
    { name: "最終の検査のないsetupを受ける", edits: [{ file: READ, find: "  if (!isFn(finalCheck)) return undefined;\n", replace: "" }] },
    { name: "ETagをdecisionのversionから取らない", edits: [{ file: READ, find: "      const etag = r.evidence.decision?.resourceVersion;", replace: "      const etag = setup.expectedAccessEpoch;" }] },
    { name: "読込みのhost errorを404にする", edits: [{ file: READ, find: "      status = spec !== undefined && unavailable ? 503 : 500;", replace: "      status = spec !== undefined && unavailable ? 503 : 404;" }] },
    { name: "upstreamのunavailableを500にする", edits: [{ file: READ, find: "      status = spec !== undefined && unavailable ? 503 : 500;", replace: "      status = 500;" }] },
    { name: "読込み中の締切を404にする", edits: [{ file: READ, find: "    } else if (r.stage === 'load' && r.reasonCode === 'DEADLINE_EXCEEDED') {\n      status = 503;\n", replace: "" }] },
    { name: "DLPが使えないときconfirmを見ない", edits: [{ file: READ, find: " && await stillStands(setup, r, signal)) {", replace: ") {" }] },
    { name: "confirmのtrue以外も503にする", edits: [{ file: READ, find: "signal }))) === true;", replace: "signal }))) !== false;" }] },
    { name: "IDの長さを見ない", edits: [{ file: READ, find: "    if (id === undefined || id.length > MAX_ID) return notFound;", replace: "    if (id === undefined) return notFound;" }] },
    { name: "prepareの例外を404にする", edits: [{ file: READ, find: "    } catch {\n      throw HOST_ERROR;\n    }\n    if (given === undefined) return notFound;", replace: "    } catch {\n      return notFound;\n    }\n    if (given === undefined) return notFound;" }] },
    { name: "settledの例外が答えを壊す", edits: [{ file: READ, find: "      try {\n        void Promise.resolve(setup.settled(outcome)).catch(() => {});\n      } catch {\n        // the host's log never changes an answer\n      }", replace: "      setup.settled(outcome);" }] },
    // The facade: upstreamLoad (§5)
    { name: "呼ぶ前にplanAccessで拒否しない", edits: [{ file: READ, find: "        use = 'refused_before_call';\n        planReasonCode = plan.reasonCode;\n        return undefined;\n", replace: "" }] },
    // RV-02 (DOC-17 R-05) refuses a stale context before the call only after a refresh; the fault is the refusal without one.
    { name: "STALE_CONTEXTも呼ぶ前に拒否する", edits: [{ file: READ, find: "      if (first.status === 'deny' && first.reasonCode === 'STALE_CONTEXT') {", replace: "      if ((first.status as string) === 'never') {" }] },
    { name: "読み直しで古い主体のまま計画する", edits: [{ file: READ, find: "          if (fresh !== undefined) subject = { principal: fresh.principal, expectedAccessEpoch: fresh.expectedAccessEpoch };\n", replace: "" }] },
    { name: "ホストのparamsを使わない", edits: [{ file: READ, find: "    params: params === undefined ? (r: UpstreamReadRequest) => ({ id: r.id }) : (r: UpstreamReadRequest) => params.call(options, r),", replace: "    params: (r: UpstreamReadRequest) => ({ id: r.id })," }] },
    // The facade: fixedRoute (§2)
    { name: "fixedRouteが要求ごとに本文を作る", edits: [{ file: FIXED, find: "handle: async () => answer });", replace: "handle: async () => ({ status: 200 as const, bytes: new TextEncoder().encode(JSON.stringify(body)) }) });" }] },
    { name: "fixedRouteがpathの引数を許す", edits: [{ file: FIXED, find: " || path.split('/').some((s) => s.startsWith(':'))", replace: "" }] },
    // The reference host (§5-§7)
    { name: "ホストがGatewayの答えを数えない", edits: [{ file: HOST, find: "      ...(hostMetrics === undefined ? {} : { metrics: { increment: (name, labels) => hostMetrics.increment(name, labels) } }),\n", replace: "" }] },
    { name: "upstream型の要求をGatewayへ送らない", edits: [{ file: HOST, find: "const gatewayPrefixes = [...(gatewayResource === undefined ? [] : [gatewayResource]), ...remote]", replace: "const gatewayPrefixes = [...(gatewayResource === undefined ? [] : [gatewayResource])]" }] },
    { name: "upstream型のpathがstoreの型と重なっても作る", edits: [{ file: HOST, find: "  if (new Set(paths).size !== paths.length) throw new TypeError('upstreamResources: paths distinct from each other and from the resources');\n", replace: "" }] },
    { name: "upstream型のpathがホストのrouteと重なっても作る", edits: [{ file: HOST, find: "    if (BUILT_IN_PATHS.includes(r.path)) throw new TypeError(`upstreamResources: ${r.path} is the path of the host's own routes`);\n", replace: "" }] },
    { name: "upstream型の最終の検査がepochを見ない", edits: [{ file: HOST, find: "          return epochOf(current) === accessEpoch ? true : 'stale';", replace: "          return true;" }] },
    { name: "upstreamの他のtenantの値を受ける", edits: [{ file: UPSTREAM, find: " || value.tenantId !== principal.tenantId", replace: "" }] },
    { name: "チケットのDLPのconfirmを渡さない", edits: [{ file: HOST, find: "        confirm: (decision) => disclosableNow(resource, caller, tenantId, id, 'read', decision, decision.signal),\n", replace: "" }] },
    { name: "Gatewayの読取りでshadowの差を記録しない", edits: [{ file: HOST, find: "          if (resource.hostAuthorization !== undefined && evidence.outcome !== 'deliver') {\n", replace: "          if (false) {\n" }] },
    // The boundary rule (§2)
    { name: "./routeのimportを境界で見ない", edits: [{ file: BOUNDARIES, find: "const reachesMark = (base, file, spec) => spec === '@accesskit-js/gateway/route' || ", replace: "const reachesMark = (base, file, spec) => " }] },
    { name: "packages/の下をすべて境界の外にする", edits: [{ file: BOUNDARIES, find: "      if (MARK_IMPORTERS.includes(rel)) continue;", replace: "      if (rel.startsWith('packages/')) continue;" }] },
  ],
};
