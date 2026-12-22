import { createReader } from './contact.ts';

// Select one of two fixed, local configurations. No client supplies policy fields.
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--invalid-policy')) {
  console.error('Usage: node run.mjs [--invalid-policy]');
  process.exitCode = 2;
} else {
  try {
    const readContact = createReader(args.length ? ['unknownField'] : ['email']);
    for (const tenant of ['org-a', 'org-b']) {
      const bytes = readContact(tenant);
      process.stdout.write(tenant + ' ');
      process.stdout.write(bytes ?? 'DENY');
      process.stdout.write('\n');
    }
  } catch (error) {
    console.error(error instanceof Error && error.message === 'POLICY_SETUP_FAILED' ? 'POLICY_SETUP_FAILED' : 'QUICKSTART_FAILED');
    process.exitCode = 1;
  }
}
