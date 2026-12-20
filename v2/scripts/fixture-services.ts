import { execFileSync } from 'node:child_process';

// Never reuse a caller's project, Compose file, credentials or service URLs.
export function newFixture(): NodeJS.ProcessEnv {
  return {
    ...process.env, COMPOSE_PROJECT_NAME: 'accesskit-v2-' + crypto.randomUUID(),
    POSTGRES_PASSWORD: crypto.randomUUID(), RUN_LIVE_PRESIDIO: '1',
  };
}

export function compose(env: NodeJS.ProcessEnv, ...args: string[]): string {
  const project = env.COMPOSE_PROJECT_NAME;
  if (!project || !/^accesskit-v2-[a-f0-9-]{36}$/.test(project)) {
    throw new Error('Expected a local AccessKit Compose project');
  }
  return execFileSync('docker', [
    'compose', '-f', 'docker-compose.yml', '-p', project, ...args,
  ], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

export function loopback(address: string): string {
  const match = /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(address);
  if (!match || Number(match[1]) > 65535) throw new Error('Invalid local AccessKit Compose binding');
  return address;
}

function endpoints(env: NodeJS.ProcessEnv) {
  const address = (service: string) => 'http://' + loopback(compose(env, 'port', service, '3000'));
  return { analyzer: address('presidio-analyzer'), anonymizer: address('presidio-anonymizer') };
}

export function connectFixture(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const db = loopback(compose(env, 'port', 'postgres', '5432'));
  const { analyzer, anonymizer } = endpoints(env);
  return {
    ...env, DATABASE_URL: 'postgresql://accesskit:' + env.POSTGRES_PASSWORD + '@' + db + '/accesskit_mvp',
    PRESIDIO_ANALYZER_URL: analyzer, PRESIDIO_ANONYMIZER_URL: anonymizer,
  };
}

// Recheck the actual bindings in each child, including the staged Week 6 copy.
export function localPresidio(env: NodeJS.ProcessEnv) {
  const urls = endpoints(env);
  if (env.PRESIDIO_ANALYZER_URL !== urls.analyzer || env.PRESIDIO_ANONYMIZER_URL !== urls.anonymizer) {
    throw new Error('Use the local AccessKit Compose Presidio endpoints');
  }
  return urls;
}
