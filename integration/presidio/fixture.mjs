// Disposable services only. Ignore ambient Compose projects, files and service URLs.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { ticketProvider } from '../../examples/reference-host/test/presidio-detector.mjs';

const file = fileURLToPath(new URL('./compose.yml', import.meta.url));
const analyzer = 'presidio-analyzer';
const anonymizer = 'presidio-anonymizer';

export function newPresidioFixture() {
  const project = 'accesskit-presidio-' + crypto.randomUUID();
  // Pass the checked-in probe as one argument (CMD, no shell). A Docker VM need not
  // share the checkout directory, and no ambient value can replace the trusted probe.
  const env = { ...process.env, AK_PRESIDIO_READINESS: readFileSync(new URL('./readiness.py', import.meta.url), 'utf8') };
  const docker = (...args) => execFileSync('docker', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  const compose = (...args) => docker('compose', '-f', file, '-p', project, ...args);
  const address = service => {
    const binding = compose('port', service, '3000');
    const found = /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(binding);
    assert.ok(found && Number(found[1]) <= 65535, 'Invalid loopback binding');
    return 'http://' + binding;
  };
  const previous = new Map();
  function start(restart = []) {
    if (restart.length) compose('restart', ...restart);
    compose('up', '-d', '--wait', '--wait-timeout', '180');
    for (const service of [analyzer, anonymizer]) {
      const id = compose('ps', '-q', service);
      const boot = docker('inspect', '-f', '{{.State.StartedAt}}', id);
      assert.ok(Number.isFinite(Date.parse(boot)));
      if (previous.has(service)) assert.equal(previous.get(service) !== boot, restart.includes(service));
      previous.set(service, boot);
    }
    const analyzerUrl = address(analyzer);
    const anonymizerUrl = address(anonymizer);
    const calls = { analyzed: 0, anonymized: 0 };
    const config = {
      analyzerUrl, anonymizerUrl, language: 'en',
      fetchImpl(url, init) {
        if (url === analyzerUrl + '/analyze') calls.analyzed++;
        else if (url === anonymizerUrl + '/anonymize') calls.anonymized++;
        else throw new Error('Unexpected endpoint');
        return fetch(url, init);
      },
    };
    return { config, calls, provider: ticketProvider(config) };
  }
  return {
    start,
    stopAnalyzer: () => compose('stop', analyzer),
    stopAnonymizer: () => compose('stop', anonymizer),
    close: () => compose('down', '-v'),
  };
}
