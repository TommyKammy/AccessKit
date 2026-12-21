import { writeCases } from '../../../integration/ticket/write-cases.mjs';
import { writePg } from './ticket-write-fixture.mjs';

writeCases('PostgreSQL', writePg);
