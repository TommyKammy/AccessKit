# V2-12　ルートのWeb標準部分を試す

[実行記録](V2-12-runtime.md)の追加試験。`556681d` の両workspaceをそれぞれの固定版でインストールし、ビルドした状態から再現する。Web用にNode互換フラグを加えない。workerdは試験用の実行ファイルだけを使う。製品間の参照やworkspace構成の変更は不要。

以下のシェル部分を同じBashで順に実行する。生成したlockはこの照合だけで使う一時ファイルである。公開用の審査済み利用側lockを置き換えない。

```bash
set -euo pipefail
root=$PWD
consumer=$(mktemp -d)
for name in core provider-casl protector-json enforcement dlp dlp-detectors gateway facade identity-jose; do
  (cd "packages/$name" && pnpm pack --pack-destination "$consumer")
done
cp docs/plan/v0.1/fixtures/{catalog.example,policy.example,authorization-cases}.json "$consumer/"
cd "$consumer"
python3 - <<'PY'
import json, tarfile
from pathlib import Path
deps = {}
for archive in sorted(Path('.').glob('*.tgz')):
    with tarfile.open(archive) as tar:
        package = json.load(tar.extractfile('package/package.json'))
    deps[package['name']] = 'file:./' + archive.name
assert len(deps) == 9
Path('package.json').write_text(json.dumps(dict(
    type='module', private=True, dependencies=deps, packageManager='pnpm@12.23.0')))
Path('pnpm-workspace.yaml').write_text(json.dumps(dict(
    minimumReleaseAge=20160, onlyBuiltDependencies=[], strictPeerDependencies=True, overrides=deps)))
PY
pnpm install --offline --ignore-scripts --lockfile-only
pnpm install --offline --ignore-scripts --frozen-lockfile
```

次の例を利用側の `smoke.mjs` に保存する。合成の認証成功を注入して認可以降を試す。HTTPサーバーは起動しない。リクエストをGatewayに直接渡す。メール検査器だけを登録し、実際のTicketの検査構成、認証、永続化、監査を代替しない。

```js
import { compilePolicy, authorize } from '@accesskit/core';
import { createCaslProvider } from '@accesskit/provider-casl';
import { compileProtectionProfile } from '@accesskit/protector-json';
import { compileDlpProfile, createScanner } from '@accesskit/dlp';
import { emailDetector } from '@accesskit/dlp-detectors/email';
import { createGateway } from '@accesskit/gateway';
import { readRoute } from '@accesskit/facade';
import policy from './policy.example.json' with { type: 'json' };
import catalog from './catalog.example.json' with { type: 'json' };
import fixtures from './authorization-cases.json' with { type: 'json' };

function check(ok, name) {
  if (!ok) throw new Error(name);
}

async function test() {
  const ref = ({ id, revision }) => ({ id, revision, digest: 'sha256:fixture-' + id });
  const result = compilePolicy(policy, { ...ref(policy), semanticsVersion: 'strict/1' },
    catalog, ref(catalog), createCaslProvider());
  check(result.status === 'ok', 'compile');
  const { compiled } = result;
  check(fixtures.cases.length === 32, 'fixtures');
  for (const { principal, resource, action, expectedAccessEpoch, expected, id } of fixtures.cases) {
    check(authorize(compiled, { principal, resource, action, expectedAccessEpoch }).outcome === expected.outcome, id);
  }
  const { principal, resource, expectedAccessEpoch } = fixtures.cases.find(c => c.id === 'F01');
  const profile = compileProtectionProfile(compiled, {
    profileId: 'web', revision: 1, resourceType: 'Ticket', action: 'read',
    mask: '***', rules: [{ field: 'internalNote', effect: 'mask' }],
  });
  const scan = compileDlpProfile({
    profileId: 'web', revision: 1, direction: 'output', mask: '***',
    detectors: [{ id: 'email', version: '1', required: true }],
    classifications: { 'contact.email': 'redact' },
  });
  check(profile.status === 'ok' && scan.status === 'ok', 'profiles');
  const dlp = createScanner(scan.profile, [emailDetector()]);
  const gateway = createGateway({
    authenticate: async () => ({ status: 'authenticated', principal }),
    monotonicNow: () => performance.now(),
    routes: [readRoute({
      path: '/v1/tickets/:id',
      prepare: ({ id }) => id !== resource.id ? undefined : {
        compiled, principal, expectedAccessEpoch, protection: profile.protection, dlp,
        load: () => ({ resource, values: { id, title: 'Example', status: 'open', internalNote: 'hidden' } }),
        finalCheck: c => c.accessEpoch === expectedAccessEpoch && c.resourceVersion === resource.version,
      },
    })],
  });
  const get = id => gateway.fetch(new Request('https://example.invalid/v1/tickets/' + id));
  const response = await get(resource.id);
  check(response.status === 200 && response.headers.get('cache-control') === 'no-store', 'response');
  check(response.headers.get('etag') === '"' + resource.version + '"', 'version');
  const dto = await response.json();
  check(Object.keys(dto).sort().join() === 'id,status,title' && dto.id === resource.id &&
    dto.status === 'open' && dto.title === 'Example', 'projection');
  check((await get('unknown')).status === 404, 'missing');
}

export default { test };
```

```bash
node --input-type=module -e "import smoke from './smoke.mjs'; await smoke.test()"
"$root/node_modules/.bin/esbuild" smoke.mjs --platform=browser --format=esm \
  --target=es2023 --bundle --outfile=worker.js --metafile=meta.json
echo '{"main":"worker.js","compatibility_date":"2026-12-03","compatibility_flags":[],"no_bundle":true}' > wrangler.json
"$root/v2/node_modules/.bin/workerd" test wrangler.json
python3 - <<'PY'
import json
inputs = json.load(open('meta.json'))['inputs']
assert not any(path.startswith(('../', '/')) for path in inputs)
packages = {path.split('/@accesskit/')[1].split('/')[0] for path in inputs if '/@accesskit/' in path}
assert packages == {'core', 'provider-casl', 'protector-json', 'enforcement',
                    'dlp', 'dlp-detectors', 'gateway', 'facade'}
PY
cd "$root"
```

Nodeの試験、workerdの `main`、入力の照合が全て正常終了すれば合格。`example.invalid` に外部接続は行わない。確認後にこの試験で作成した一時ディレクトリだけを片付ける。
