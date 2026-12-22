// The candidate is a separate, verified checkout. No dependencies in the evidence checkout.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const load = file => import(pathToFileURL(resolve(file)));
export const host = file => load('examples/reference-host/' + file);
export const fromPackage = dir => createRequire(resolve(dir, 'package.json'));
export const app = fromPackage('examples/reference-host');
export const pg = await load('packages/plan-kysely/test/pg-support.mjs');
export const idp = await host('test/idp.mjs');
export const { ticketReadContract } = await host('src/ticket-detail/store.mjs');
