#!/usr/bin/env node
/* Seeds D1 `catalogue_blocklist` from `api/library/catalogue-hashes.json` without
 * bundling the 878 KB JSON file inside the Cloudflare Worker (Workers Free 3 MiB bundle limit).
 *
 * Usage:
 *   node scripts/cloudflare/seed-catalogue-hashes.mjs --local
 *   node scripts/cloudflare/seed-catalogue-hashes.mjs --remote
 *   node scripts/cloudflare/seed-catalogue-hashes.mjs --dry-run
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HASH_FILE = path.join(ROOT, 'api/library/catalogue-hashes.json');
const WRANGLER_CFG = path.join(ROOT, 'cloudflare/wrangler.jsonc');
const HASH_RE = /^[a-f0-9]{64}$/;
const ROWS_PER_INSERT = 250;
const INSERTS_PER_FILE = 12; // ~3,000 hashes (~210 KB) per wrangler --file batch

const args = new Set(process.argv.slice(2));
const isRemote = args.has('--remote');
const isDryRun = args.has('--dry-run');
const keepSql = args.has('--keep-sql');
const argVal = (flag) => {
  const arr = process.argv.slice(2);
  const i = arr.indexOf(flag);
  return i >= 0 && i + 1 < arr.length ? arr[i + 1] : null;
};
const envName = argVal('--env') || '';
const envArgs = envName ? ['--env', envName] : ['--env='];
const DB_NAME = argVal('--db') || (envName === 'staging' ? 'opengym-staging-db' : 'opengym-db');

const raw = JSON.parse(fs.readFileSync(HASH_FILE, 'utf8'));
const hashes = Array.isArray(raw?.hashes) ? raw.hashes : [];
const valid = hashes.filter((h) => typeof h === 'string' && HASH_RE.test(h));
if (valid.length === 0 || valid.length !== hashes.length) {
  console.error(`Invalid hash list in ${HASH_FILE}: total=${hashes.length}, valid=${valid.length}`);
  process.exit(1);
}

const outDir = argVal('--out-dir') || fs.mkdtempSync(path.join(os.tmpdir(), 'opengym-cat-seed-'));
fs.mkdirSync(outDir, { recursive: true });

const inserts = [];
for (let i = 0; i < valid.length; i += ROWS_PER_INSERT) {
  const slice = valid.slice(i, i + ROWS_PER_INSERT);
  const values = slice.map((h) => `('${h}')`).join(',');
  inserts.push(`INSERT OR IGNORE INTO catalogue_blocklist (hash) VALUES ${values};`);
}

const batchFiles = [];
for (let i = 0; i < inserts.length; i += INSERTS_PER_FILE) {
  const fileIdx = String(batchFiles.length + 1).padStart(2, '0');
  const filePath = path.join(outDir, `catalogue_${fileIdx}.sql`);
  fs.writeFileSync(filePath, inserts.slice(i, i + INSERTS_PER_FILE).join('\n') + '\n', 'utf8');
  batchFiles.push(filePath);
}

console.log(`Prepared ${valid.length} catalogue hashes across ${batchFiles.length} SQL batch file(s) in ${outDir}`);

if (!isDryRun) {
  const targetFlag = isRemote ? '--remote' : '--local';
  const cfDir = path.join(ROOT, 'cloudflare');
  for (let i = 0; i < batchFiles.length; i++) {
    const f = batchFiles[i];
    console.log(`[${i + 1}/${batchFiles.length}] Executing ${path.basename(f)} on ${DB_NAME} (${targetFlag}${envName ? ' env=' + envName : ''})...`);
    execFileSync(
      'npx',
      ['wrangler', 'd1', 'execute', DB_NAME, targetFlag, ...envArgs, '--file', f, '-c', WRANGLER_CFG, '--yes'],
      { cwd: cfDir, stdio: 'inherit' },
    );
  }
  const verifyOut = execFileSync(
    'npx',
    [
      'wrangler', 'd1', 'execute', DB_NAME, targetFlag, ...envArgs,
      '--command', 'SELECT COUNT(*) AS count FROM catalogue_blocklist;',
      '--json', '-c', WRANGLER_CFG,
    ],
    { cwd: cfDir, encoding: 'utf8' },
  );
  const parsed = JSON.parse(verifyOut);
  const count = parsed?.[0]?.results?.[0]?.count ?? null;
  console.log(`Verified D1 catalogue_blocklist count: ${count} (source: ${valid.length})`);
  if (Number(count) < valid.length) {
    console.error(`Mismatch: expected at least ${valid.length} rows, got ${count}`);
    process.exit(1);
  }
}

if (!keepSql && !argVal('--out-dir') && !isDryRun) {
  fs.rmSync(outDir, { recursive: true, force: true });
}
