import { test } from 'node:test';
import { connect, createDatabase, createRole } from './pg-support.mjs';
import { projectDefinition } from '../../../examples/reference-host/config/project-contract.mjs';
import { projectCases } from '../../../examples/reference-host/test/project-cases.mjs';

test('V2-21: Project classification propagates through real rows, HTTP, replay and both audits', async t => {
  const database = 'v221_project';
  const owner = await createDatabase(database);
  t.after(() => owner.destroy());
  async function login(user) {
    const password = await createRole(owner, user, 'nosuperuser nobypassrls');
    return () => connect({ database, user, password, max: 4 });
  }
  await projectCases({ owner, writer: await login('project_writer'), worker: await login('project_worker'),
    previous: JSON.parse(JSON.stringify(projectDefinition('INTERNAL'))) });
});
