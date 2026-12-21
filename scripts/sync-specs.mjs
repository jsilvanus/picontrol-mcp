// Copies the OpenAPI specs from checkouts of the upstream repos into openapi/.
// Usage: npm run spec:sync [-- --pimatrix ../pimatrix --pivoice ../pivoice]
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';

const args = process.argv.slice(2);
const pick = (flag, fallback) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : fallback; };
const sources = { pimatrix: pick('--pimatrix', '../pimatrix'), pivoice: pick('--pivoice', '../pivoice') };
// JSON specs (pigateway, pipoe) are copied as-is; they are used for reference and typed clients.
const jsonSources = { pigateway: pick('--pigateway', '../pigateway'), pipoe: pick('--pipoe', '../pipoe') };

for (const [name, dir] of Object.entries(sources)) {
  await copyFile(join(dir, 'openapi', 'openapi.yaml'), join('openapi', `${name}.yaml`));
  console.log(`openapi/${name}.yaml <- ${dir}/openapi/openapi.yaml`);
}
for (const [name, dir] of Object.entries(jsonSources)) {
  await copyFile(join(dir, 'openapi', 'openapi.json'), join('openapi', `${name}.json`));
  console.log(`openapi/${name}.json <- ${dir}/openapi/openapi.json`);
}
