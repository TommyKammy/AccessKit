import { load } from './candidate.mjs';
import { parity } from './trial.mjs';
const { newPresidioFixture } = await load('integration/presidio/fixture.mjs');
const fixture = newPresidioFixture();
try {
  const services = fixture.start();
  await parity(services);
  console.log('Parity OK', services.calls);
} finally { fixture.close(); }
