// adapter-cloudflare exports only the default fetch handler. Append the private
// service-binding entrypoints after vite build so wrangler bundles them too.
import { readFileSync, writeFileSync } from 'node:fs';

const worker = '.svelte-kit/cloudflare/_worker.js';
const source = readFileSync(worker, 'utf8');
const exports = [
	"export { OfficeStorage } from '../../src/lib/server/office-entrypoint.ts';",
	"export { DesignStorage } from '../../src/lib/server/design-entrypoint.ts';"
];
const missing = exports.filter((line) => !source.includes(line));
if (missing.length) writeFileSync(worker, `${source}\n${missing.join('\n')}\n`);
console.log(`OfficeStorage and DesignStorage entrypoints exported from ${worker}`);
