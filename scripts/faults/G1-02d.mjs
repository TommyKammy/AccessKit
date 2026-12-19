// G1-02d (docs/measurements/G1-02d-gateway-ticket-get.md): faults in the reference host's Gateway route
// (examples/reference-host/src/host.mjs: the dispatch, the authenticator, the request's caller, the
// answer, the log), its identity bindings (directory.mjs), its use of @accesskit/gateway/json for request
// bodies and stored policy documents (host.mjs, policy.mjs), and the Gateway's deadline reason
// (packages/gateway/src/index.ts, TypeScript: the first stage builds it, and `after` builds the restored
// source again). Each must fail the reference host's tests over real loopback HTTP or the Gateway's own.

const HOST = "examples/reference-host/src/host.mjs";
const DIRECTORY = "examples/reference-host/src/directory.mjs";
const POLICY = "examples/reference-host/src/policy.mjs";
const GATEWAY = "packages/gateway/src/index.ts";
// G1-03c: the facade composes the Gateway route now (ADR-060 §2, §3): it is built with the gateway.
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/gateway", "packages/facade"] };
const host = (file) => ({ name: file.replace(/\.test\.mjs$/, ""), argv: ["node", "--test", `examples/reference-host/test/${file}`] });

export default {
  id: "G1-02d",
  record: "docs/measurements/G1-02d-gateway-ticket-get.md",
  stages: [
    build,
    { name: "gateway.gateway.test", argv: ["node", "--test", "packages/gateway/test/gateway.test.mjs"] },
    host("gateway.test.mjs"),
    host("host.test.mjs"),
    host("dlp.test.mjs"),
    host("write.test.mjs"),
    host("pap.test.mjs"),
  ],
  after: [build],
  faults: [
    // The dispatch: every GET under /v1/tickets/ goes to the Gateway, and the node:http entry has no path to it.
    { name: "GatewayへのGETを振り分けない", edits: [{ file: HOST, find: "    if (gatewayListener !== undefined && req.method === 'GET' && gatewayPrefixes.some((p) => req.url?.startsWith(p))) return gatewayListener(req, res);\n", replace: "" }] },
    { name: "正規のpathだけをGatewayへ送る", edits: [{ file: HOST, find: "gatewayPrefixes.some((p) => req.url?.startsWith(p))) return gatewayListener(req, res);", replace: "/^\\/v1\\/tickets\\/[A-Za-z0-9._~-]+$/.test(req.url ?? '')) return gatewayListener(req, res);" }] },
    {
      name: "振り分けず、旧入口もチケットのGETに答える",
      edits: [
        { file: HOST, find: "    if (gatewayListener !== undefined && req.method === 'GET' && gatewayPrefixes.some((p) => req.url?.startsWith(p))) return gatewayListener(req, res);\n", replace: "" },
        { file: HOST, find: "      if (resource === gatewayResource) return notFound();\n", replace: "" },
      ],
    },
    {
      name: "旧入口のチケットのGETの拒否を外す",
      edits: [{ file: HOST, find: "      if (resource === gatewayResource) return notFound();\n", replace: "" }],
      equivalent: "振り分けが、/v1/tickets/で始まるGETをすべてGatewayへ送るので、旧入口のこの行には届かない（防御の二重化）",
    },
    // The authenticator and the identity bindings.
    { name: "token profileを束縛の照合に入れない", edits: [{ file: DIRECTORY, find: "JSON.stringify([profileId, issuer, subject])", replace: "JSON.stringify([issuer, subject])" }] },
    { name: "今のsnapshotがない主体も認証する", edits: [{ file: HOST, find: "        if (snapshot === undefined) return UNAUTHENTICATED;\n", replace: "" }] },
    // The request's caller.
    { name: "要求のsnapshotを更新で置き換えない", edits: [{ file: HOST, find: "refresh: () => (held = directory.snapshotOf(principalId, tenantId)),", replace: "refresh: () => directory.snapshotOf(principalId, tenantId)," }] },
    { name: "今の主体の代わりに要求のsnapshotで確かめる", edits: [{ file: HOST, find: "      current: () => directory.snapshotOf(principalId, tenantId),", replace: "      current: () => held," }] },
    // The answer and the log.
    // G1-03c: the Gateway route's answer and its ETag are @accesskit/facade's (ADR-060 §3), so this fault is
    // made there; the build stage builds the facade too.
    { name: "ETagを返さない", edits: [{ file: "packages/facade/src/read.ts", find: "{ status: 200, bytes: r.response.copyBytes(), etag };", replace: "{ status: 200, bytes: r.response.copyBytes() };" }] },
    { name: "handlerの例外をホストのログに残さない", edits: [{ file: HOST, find: "      log({ correlationId, route, result: 'host_error', error: e instanceof Error ? e.name : 'unknown' });\n      throw e;", replace: "      throw e;" }] },
    { name: "handlerの例外を二重に記録する", edits: [{ file: HOST, find: "if (event.kind !== 'handler_error') log(", replace: "if (event.kind !== '') log(" }] },
    { name: "ホストの締切をGatewayに渡さない", edits: [{ file: HOST, find: "      limits: { deadlineMs },\n", replace: "" }] },
    // @accesskit/gateway/json for request bodies and stored policy documents (DOC-10 (c)).
    { name: "本文の深さの上限を1つ緩める", edits: [{ file: HOST, find: "Object.freeze({ maxDepth: MAX_BODY_DEPTH, maxNodes: MAX_BODY_NODES })", replace: "Object.freeze({ maxDepth: MAX_BODY_DEPTH + 1, maxNodes: MAX_BODY_NODES })" }] },
    { name: "本文をJSON.parseだけで読む", edits: [{ file: HOST, find: "  const parsed = parseStrictJson(read.bytes, BODY_LIMITS);", replace: "  let parsed;\n  try { parsed = { status: 'ok', value: JSON.parse(new TextDecoder().decode(read.bytes)) }; } catch { parsed = { status: 'invalid' }; }" }] },
    { name: "保存したpolicy文書をJSON.parseだけで読む", edits: [{ file: POLICY, find: "  const parsed = parseStrictJson(bytes, DOCUMENT_LIMITS);", replace: "  let parsed;\n  try { parsed = { status: 'ok', value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }; } catch { parsed = { status: 'invalid' }; }" }] },
    // The Gateway's deadline reason.
    { name: "締切の理由をTimeoutErrorにしない", edits: [{ file: GATEWAY, find: "deadline.abort(new DOMException('The request deadline passed', 'TimeoutError'))", replace: "deadline.abort()" }] },
  ],
};
