// ADR-063. Only the stage composers below construct successful protected
// answers. The host sees a frozen answer and defensive copies. No public
// API accepts caller-supplied bytes as evidence of protection.
import type { GatewayRoute, RouteAnswer } from '../index.js';
import type { RouteDefinition } from '../route-types.js';
import { markRoute } from '../mark.js';
import type { ProtectedResponse } from '@accesskit-js/protector-json';
import type { JsonValue } from '../upstream.js';
import { isJsonValue } from './fixed.js';

const encoder = new TextEncoder();
const sealed = new WeakMap<object, number>();

function finish(bytes: Uint8Array, etag?: string): RouteAnswer {
  const answer = Object.freeze({
    status: 200 as const,
    get bytes() { return bytes.slice(); },
    ...(etag === undefined ? {} : { etag }),
  });
  sealed.set(answer, bytes.byteLength);
  return answer;
}

export function protectedRoute<P>(route: RouteDefinition<P>): GatewayRoute<P> {
  return markRoute(route, sealed);
}

export function detailAnswer(item: ProtectedResponse, etag: string): RouteAnswer {
  return finish(item.copyBytes(), etag);
}

function join(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
  return bytes;
}

export function listAnswer(items: readonly ProtectedResponse[], cursor?: string): RouteAnswer {
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(cursor))) {
    throw new TypeError('Invalid continuation');
  }
  const parts: Uint8Array[] = [encoder.encode('{"items":[')];
  for (const [index, item] of items.entries()) {
    if (index) parts.push(encoder.encode(','));
    parts.push(item.copyBytes());
  }
  parts.push(encoder.encode(cursor === undefined ? ']}' : '],"nextCursor":"' + cursor + '"}'));
  return finish(join(parts));
}

export function receiptAnswer(receipt: Readonly<Record<string, JsonValue>>, item?: ProtectedResponse, etag?: string): RouteAnswer {
  if (!isJsonValue(receipt)) throw new TypeError('Invalid receipt');
  const text = JSON.stringify(receipt);
  if (typeof text !== 'string' || !text.startsWith('{')) throw new TypeError('Invalid receipt');
  const parts: Uint8Array[] = [encoder.encode('{"receipt":' + text)];
  if (item !== undefined) parts.push(encoder.encode(',"item":'), item.copyBytes());
  parts.push(encoder.encode('}'));
  return finish(join(parts), etag);
}
