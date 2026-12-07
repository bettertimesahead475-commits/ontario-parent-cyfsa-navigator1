import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const base = new URL('../d1/legal-kb/', import.meta.url);
const inventories = [
  'case-review-source-inventory.json',
  'charter-scc-source-inventory.json',
].filter(name => existsSync(new URL(name, base)))
  .map(name => JSON.parse(readFileSync(new URL(name, base), 'utf8')));
if (!inventories.length) throw Error('No reviewed source manifests');
writeFileSync(new URL('../functions/api/_legal-case-review-source-manifests.ts', import.meta.url),
  '// Generated from the reviewed law manifests. Run scripts/build-case-legal-source-manifests.mjs.\n' +
  'export const caseReviewSourceManifests = ' + JSON.stringify(inventories, null, 2) + ' as const;\n');
