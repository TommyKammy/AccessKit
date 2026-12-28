// V2-06: an isolated, synthetic HTTP composition. There is no session fallback.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { createBearerAuthenticator, createGateway, GATEWAY_LIMITS } from '@accesskit-js/gateway';
import { parseStrictJson } from '@accesskit-js/gateway/json';
import { readRoute, listRoute } from '@accesskit-js/gateway/facade';
import { sha256 } from '../policy.mjs';
import { openDirectory } from '../directory.mjs';
import { dlpScanners } from '../dlp.mjs';
import { operationRoutes } from './operations.mjs';
import { ticketRulesHold } from '../write.mjs';
import { openDetailStore } from './store.mjs';

// The host revokes a verified signing input, independently of role changes.
// Neither compact tokens nor their references enter the audit or telemetry.
const credentialRef = token => sha256(token.slice(0, token.lastIndexOf('.')));

// No detector can replace writable text. Require a positive,
// unchanged zero-finding answer. Race even providers that ignore cancellation.
async function inspectText(provider, text, requestSignal) {
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(300)]);
  if (signal.aborted) return 'unavailable';
  const { promise, resolve } = Promise.withResolvers();
  const abort = () => resolve(undefined);
  signal.addEventListener('abort', abort, { once: true });
  const start = performance.now();
  try {
    const result = await Promise.race([promise, provider.anonymizeText(text, signal)]);
    if (signal.aborted || performance.now() - start >= 300 || result?.ok !== true) return 'unavailable';
    const { entitiesDetected, anonymizedText } = result.value;
    if (!Number.isSafeInteger(entitiesDetected) || entitiesDetected < 0 || typeof anonymizedText !== 'string') {
      return 'unavailable';
    }
    if (entitiesDetected > 0) return 'block';
    return anonymizedText === text ? 'clean' : 'unavailable';
  } catch {
    return 'unavailable';
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function failure(status, correlationId) {
  const code = { 401: 'unauthenticated', 404: 'not_found', 503: 'unavailable' }[status];
  return Response.json({ code, correlationId }, { status, headers: {
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    ...(status === 401 ? { 'www-authenticate': 'Bearer' } : {}),
  } });
}

// The source is a controlled English fixture. Do not infer language from a
// header or use the English detector as a fallback for other corpora.
export function createTicketDetailHost({ path, identity, provider, corpusLanguage }) {
  if (corpusLanguage !== 'en') throw new TypeError('Only the English synthetic corpus is supported');
  return createTicketHost({ store: openDetailStore(path), directory: openDirectory(path), identity, provider, corpusLanguage });
}

// Opt in only on a freshly initialized integration database.
export function createTicketWriteHost({ path, identity, provider, corpusLanguage }) {
  if (corpusLanguage !== 'en') throw new TypeError('Only the English synthetic corpus is supported');
  return createTicketHost({ store: openDetailStore(path, { writes: true }), directory: openDirectory(path), identity, provider, corpusLanguage });
}

// One Gateway for the registered operations. PostgreSQL supplies list support;
// a store without write support cannot register PATCH or receipt routes.
export const ticketModel = Object.freeze({
  type: 'Ticket', path: '/v1/tickets', purpose: 'ticket.update', text: 'title',
  writable: Object.freeze(['title', 'status']), rulesHold: ticketRulesHold,
});

export function createTicketHost(options) {
  return createResourceHost(options, ticketModel);
}

// The host selects this descriptor at startup. No request or claim selects a model.
export function createResourceHost({ store, directory, identity, provider, corpusLanguage, monotonicNow = () => performance.now() }, model) {
  if (corpusLanguage !== 'en') throw new TypeError('Only the English synthetic corpus is supported');
  const fixed = dlpScanners({ output: new URL('../../config/ticket-output.dlp.json', import.meta.url) }).output;
  // Keep the authenticated decision bound to this invocation across Gateway
  // and Facade. Neither the Gateway nor its unchecked result is exposed.
  const requests = new AsyncLocalStorage();
  const bearer = createBearerAuthenticator({
    now: () => identity.now(),
    async verify(token, now, signal) {
      const unavailable = { status: 'unavailable' };
      if (signal.aborted) return unavailable;
      let verified;
      try { verified = await identity.verify(token, now, signal); }
      catch { return unavailable; }
      if (signal.aborted) return unavailable;
      if (verified.status !== 'verified') return verified;
      // Only narrow the verified profile. No claim grants a scope or a role.
      const decoded = parseStrictJson(Buffer.from(token.split('.')[1], 'base64url'), { maxDepth: 16, maxNodes: 1000 });
      const c = decoded.value;
      if (decoded.status !== 'ok' || !Number.isSafeInteger(c?.exp) || Object.hasOwn(c, 'act') ||
          (Object.hasOwn(c, 'ak_ch') && (!Array.isArray(c.ak_ch) || !c.ak_ch.includes('http')))) {
        return { status: 'rejected' };
      }
      const credential = credentialRef(token);
      let revoked;
      try { revoked = await store.isRevoked(credential); }
      catch { return unavailable; }
      if (signal.aborted) return unavailable;
      if (revoked || c.exp * 1000 <= identity.now().getTime()) return { status: 'rejected' };
      Object.assign(requests.getStore(), { expires: c.exp * 1000, credential });
      return verified;
    },
    async resolve(verified, signal) {
      if (signal.aborted) return { status: 'unavailable' };
      let principal;
      try {
        const bound = directory.identity(verified);
        principal = bound && await directory.snapshotOf(bound.principalId, bound.tenantId);
      } catch { return { status: 'unavailable' }; }
      if (signal.aborted) return { status: 'unavailable' };
      return principal ? { status: 'authenticated', principal } : { status: 'rejected' };
    },
  });

  // Every route binds the verified credential to the Gateway's signal and
  // monotonic clock. The operation-specific checks still run at their own
  // transaction boundaries, including after waits for locks and scanners.
  function bind({ principal, signal, deadlineExpired, correlationId }) {
    const state = requests.getStore();
    if (typeof deadlineExpired !== 'function' || !state.credential || !Number.isFinite(state.expires)) {
      throw new Error('Missing request context');
    }
    const context = Object.freeze({ principal, channel: 'http', correlationId, signal, deadlineExpired,
      expires: state.expires, credential: state.credential });
    const valid = () => !signal.aborted && !deadlineExpired() && identity.now().getTime() < context.expires;
    return { state, context, valid };
  }

  const detail = readRoute({
    path: model.path + '/:id',
    prepare(request) {
      const { principal, signal, deadlineExpired, id } = request;
      const { state, context: bound, valid } = bind(request);
      const context = Object.freeze({ ...bound, id });
      state.context = context;
      const requestStatus = code => signal.aborted || deadlineExpired() ? 503 : identity.now().getTime() >= context.expires ? 401 : code;
      // A cancelled finalCheck may still own a queued transaction. Join that
      // transaction on refusal instead of auditing twice or freeing its slot.
      let recording;
      async function record(status) {
        try {
          const ctx = { ...context, version: state.version, requestStatus };
          state.detailStatus = await store.finish(ctx, requestStatus(status));
        } catch {
          state.detailStatus = 503;
        }
        return requestStatus(state.detailStatus);
      }
      let text;
      async function current({ accessEpoch, resourceVersion }) {
        return valid() && !await store.isRevoked(context.credential) && valid() &&
          principal.accessEpoch === accessEpoch && state.version === resourceVersion &&
          store.current(principal, id, resourceVersion);
      }
      const setup = trackSetup(state, {
        // Keep the detail alive across callback gaps until the Facade has
        // joined the decision audit. Late callbacks still own their own hold.
        settled() { release(state); },
        compiled: store.compiled, protection: store.protection, principal,
        expectedAccessEpoch: principal.accessEpoch, dlp: fixed,
        async load() {
          const loaded = await store.load(principal, id);
          state.version = loaded?.resource.version;
          text = loaded?.values[model.text];
          return loaded;
        },
        // The existing scanner and seal run first. The additional veto can
        // withhold those bytes, never deserialize, replace or augment them.
        async finalCheck(check) {
          if (!await current(check)) return false;
          const result = await inspectText(provider, text, signal);
          if (!await current(check)) return false;
          state.unavailable = result === 'unavailable';
          if (result !== 'clean') return false;
          recording ??= record(200);
          return await recording === 200;
        },
        async recordRefusal(status) {
          recording ??= record(status === 404 && state.unavailable ? 503 : status);
          await recording;
        },
        confirm: current,
      });
      retain(state);
      return setup;
    },
  });
  const routes = [detail];
  if (store.list) routes.push(listRoute({
    path: model.path, statuses: store.statuses,
    prepare(request, query) {
      const { state, context, valid } = bind(request);
      const { principal, signal, correlationId, credential } = context;
      const cancelled = () => signal.aborted || context.deadlineExpired();
      const credentialLost = () => state.page.rejected || identity.now().getTime() >= context.expires;
      state.page = { correlationId, cancelled, credentialLost };
      const page = store.list({ principal, correlationId, query, credential, valid, cancelled, credentialLost,
        rejectCredential() { state.page.rejected = true; } });
      // listRoute awaits all page work and calls finish once, even on failure.
      // Keep one reference across the gaps between callbacks after an early 503.
      const setup = {
        compiled: store.compiled, protection: store.protection, principal,
        expectedAccessEpoch: principal.accessEpoch, dlp: fixed,
        select: page.select,
        async checkItem({ values }) {
          return valid() && await inspectText(provider, values[model.text], signal) === 'clean' && valid();
        },
        async finish(status) {
          try {
            const result = await page.finish(status);
            state.page.confirmed = result.status === 200 && valid();
            return result;
          } finally {
            release(state);
          }
        },
      };
      retain(state);
      return setup;
    },
  }));
  if (store.ops) routes.push(...operationRoutes({
    store, bind, trackSetup, model, dlp: fixed,
    inputDlp: dlpScanners({ input: new URL('../../config/ticket-input.dlp.json', import.meta.url) }).input,
    inspectText: (text, signal) => inspectText(provider, text, signal),
  }));
  // One slot per admitted request. The response and the read lifecycles
  // (or individual callbacks on other routes) can outlive each other.
  let active = 0;
  function retain(state) {
    if (!state.holds) throw new Error('Request closed');
    state.holds++;
  }
  function release(state) {
    if (--state.holds === 0) active--;
  }
  async function track(state, run) {
    retain(state);
    try { return await run(); }
    finally { release(state); }
  }
  // Only the host's own async setup callbacks. Configuration and protected
  // values pass through unchanged; the Facade still owns route construction.
  function trackSetup(state, setup) {
    for (const [name, callback] of Object.entries(setup)) {
      if (name !== 'settled' && typeof callback === 'function') setup[name] = (...args) => track(state, () => callback(...args));
    }
    return setup;
  }
  const gateway = createGateway({ routes, monotonicNow, async authenticate(headers, signal) {
    if (active >= GATEWAY_LIMITS.maxConcurrent) return { status: 'unavailable' };
    active++;
    const state = requests.getStore();
    state.holds = 1;
    return track(state, () => bearer(headers, signal));
  } });
  const fetch = request => requests.run({ end: performance.now() + GATEWAY_LIMITS.deadlineMs }, async () => {
    const state = requests.getStore();
    try {
      const response = await gateway.fetch(request);
      if (state.operation) return await finishOperation(state, response);
      return finishRead(state, response);
    } finally {
      if (state.holds) release(state);
    }
  });

  async function finishOperation(state, response) {
    const { correlationId, unknown, credential, signal, deadlineExpired, recordDenied } = state.operation;
    const cancelled = () => signal.aborted || deadlineExpired() || performance.now() >= state.end;
    const unavailable = () => failure(503, correlationId);
    if (unknown || cancelled()) return unavailable();
    if (response.status !== 200) {
      const { promise, resolve } = Promise.withResolvers();
      const stop = () => resolve('unavailable');
      const timer = setTimeout(stop, Math.ceil(state.end - performance.now()));
      signal.addEventListener('abort', stop, { once: true });
      try {
        const pending = track(state, async () => {
          if (response.status === 400 && recordDenied) await recordDenied();
          if (cancelled()) return 'unavailable';
          return await store.isRevoked(credential) ? 'revoked' : 'current';
        }).catch(() => 'unavailable');
        const result = await Promise.race([pending, promise]);
        if (cancelled() || result === 'unavailable') return unavailable();
        if (result === 'revoked') return failure(401, correlationId);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
      }
    }
    if (identity.now().getTime() >= state.expires) return failure(401, correlationId);
    return response.status === 500 ? unavailable() : response;
  }

  function finishRead(state, response) {
    const ctx = state.context;
    if (state.page) {
      const { correlationId, cancelled, credentialLost, confirmed } = state.page;
      if (cancelled()) return failure(503, correlationId);
      if (credentialLost()) return failure(401, correlationId);
      if (response.status === 200 && !confirmed) return failure(503, correlationId);
      return response;
    }
    if (!ctx) {
      if (response.status === 200) return failure(503, crypto.randomUUID());
      return response;
    }
    if (ctx.signal.aborted || ctx.deadlineExpired()) return failure(503, ctx.correlationId);
    if (identity.now().getTime() >= ctx.expires || state.detailStatus === 401) return failure(401, ctx.correlationId);
    if (state.detailStatus === 404) return failure(404, ctx.correlationId);
    if (response.status !== 200 || state.detailStatus !== 200) return failure(503, ctx.correlationId);
    return response;
  }
  // Node still has the original request target. A Web Request may already
  // have lost path segments during URL resolution.
  const handle = getRequestListener(fetch);
  const server = createServer((req, res) => {
    const target = req.url ?? '';
    const path = target.split('?', 1)[0];
    const status = Buffer.byteLength(target, 'latin1') > GATEWAY_LIMITS.maxUrlBytes ? 414
      : target.includes('#') || !path.startsWith('/') || path.includes('\\') ? 400
        : path.startsWith('//') || path.includes('%') || path.split('/').some(s => s === '.' || s === '..') ? 404 : 0;
    if (!status) return handle(req, res);
    const code = { 400: 'bad_request', 404: 'not_found', 414: 'uri_too_long' }[status];
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', connection: 'close' });
    res.end(JSON.stringify({ code, correlationId: crypto.randomUUID() }));
  });
  return {
    directory,
    revoke: token => store.revoke(credentialRef(token)),
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port));
    }),
    async close() {
      if (server.listening) await new Promise(resolve => server.close(resolve));
      await directory.close();
      await store.close();
    },
  };
}
