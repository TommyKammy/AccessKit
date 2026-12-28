// V2-11. Consumer-owned wiring. The verifier, current authority, transactions,
// protection and audit belong to the host. This module has no workspace imports.
import type { PrincipalSnapshot } from '@accesskit-js/core';
import {
  createBearerAuthenticator, createGateway, type BearerOptions, type Gateway,
} from '@accesskit-js/gateway';
import {
  listRoute, readRoute, receiptRoute, writeRoute,
  type ListRouteOptions, type ReadRouteOptions, type ReceiptRouteOptions, type WriteRouteOptions,
} from '@accesskit-js/gateway/facade';

interface TicketHost {
  readonly identity: BearerOptions<PrincipalSnapshot>;
  readonly monotonicNow: () => number;
  readonly detail: ReadRouteOptions<PrincipalSnapshot>['prepare'];
  readonly list: ListRouteOptions<PrincipalSnapshot>['prepare'];
  readonly write: WriteRouteOptions<PrincipalSnapshot>['prepare'];
  readonly receipt: ReceiptRouteOptions<PrincipalSnapshot>['prepare'];
}

export function ticketGateway(host: TicketHost): Gateway {
  const item = '/v1/tickets/:id';
  return createGateway<PrincipalSnapshot>({
    authenticate: createBearerAuthenticator(host.identity),
    monotonicNow: host.monotonicNow,
    routes: [
      readRoute({ path: item, prepare: host.detail }),
      listRoute({ path: '/v1/tickets', statuses: ['open', 'resolved', 'closed'], prepare: host.list }),
      writeRoute({ path: item, prepare: host.write }),
      receiptRoute({ path: '/v1/operations/:id', prepare: host.receipt }),
      receiptRoute({ path: '/v1/operations', operationIdInQuery: true, prepare: host.receipt }),
    ],
  });
}
