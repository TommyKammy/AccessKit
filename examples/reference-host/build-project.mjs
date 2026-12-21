import { readFileSync, writeFileSync } from 'node:fs';
import { projectDefinition } from './config/project-contract.mjs';

const output = new URL('./config/project.generated.json', import.meta.url);
const bytes = JSON.stringify(projectDefinition(), null, 2) + '\n';
if (process.argv[2] === '--write') writeFileSync(output, bytes);
else if (readFileSync(output, 'utf8') !== bytes) throw new Error('Regenerate with pnpm run build:project');
