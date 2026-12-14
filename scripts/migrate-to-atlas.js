#!/usr/bin/env node
/**
 * Copies Marlytics data into a MongoDB (e.g. Atlas) cluster.
 *
 * Sources (pick one):
 *   --file <export.json>        an export produced by Marlytics (Extended JSON)
 *   --from "<mongodb-uri>"      another MongoDB, e.g. the local one: "mongodb://127.0.0.1:27018/?directConnection=true"
 *
 * Target:
 *   --to "<mongodb-uri>"        the destination cluster. It is also saved as MONGO_URI in keys/dev.env (git-ignored),
 *                               so `npm run dev` uses it from then on. Without --to, MONGO_URI from the environment
 *                               or keys/dev.env is used.
 *
 * Safe to run more than once: it only inserts documents that are not there yet. It never updates or deletes.
 * Run it from the marlytics-api folder after `npm ci` and `npm run keys`.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createCipheriv, randomBytes } = require('node:crypto');
const { MongoClient, BSON, MongoBulkWriteError } = require('mongodb');

const SKIP = new Set(['refresh_tokens', 'idempotency_keys', 'oauth_states']);
const ENV_FILE = path.join(process.cwd(), 'keys', 'dev.env');

const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const mask = (uri) => String(uri).replace(/\/\/([^:@/]+):[^@]*@/, '//$1:****@');

function readEnvFile() {
  if (!fs.existsSync(ENV_FILE)) return {};
  return Object.fromEntries(fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/).map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)).filter(Boolean).map((m) => [m[1], m[2]]));
}

function saveMongoUri(uri) {
  if (!fs.existsSync(ENV_FILE)) throw new Error('keys/dev.env not found. Run "npm run keys" in the marlytics-api folder first.');
  const lines = fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/).filter((l) => l && !/^\s*MONGO_URI\s*=/.test(l));
  lines.push(`MONGO_URI=${uri}`);
  fs.writeFileSync(ENV_FILE, lines.join('\n') + '\n', { mode: 0o600 });
  console.log(`Saved MONGO_URI to keys/dev.env (not committed to git): ${mask(uri)}`);
}

/** Same format as libs/common/src/crypto.ts encrypt(): v1.<iv>.<tag>.<ciphertext>, account id as associated data. */
function encrypt(plaintext, key, aad) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}

async function loadSource() {
  const file = arg('--file');
  const from = arg('--from');
  if (!!file === !!from) throw new Error('Choose exactly one source: --file <export.json> or --from "<mongodb-uri>".');
  if (file) {
    const data = BSON.EJSON.parse(fs.readFileSync(file, 'utf8'), { relaxed: false });
    if (data.format !== 'marlytics-export-v1') throw new Error('This file is not a Marlytics export.');
    console.log(`Source: export file ${path.basename(file)} (exported ${data.exportedAt})`);
    return { databases: data.databases, fromExport: true };
  }
  const client = await MongoClient.connect(from, { serverSelectionTimeoutMS: 10000 });
  const databases = {};
  for (const { name } of (await client.db().admin().listDatabases()).databases) {
    if (!name.startsWith('marlytics_')) continue;
    databases[name] = {};
    for (const col of await client.db(name).listCollections().toArray()) {
      if (col.type === 'view' || SKIP.has(col.name)) continue;
      databases[name][col.name] = await client.db(name).collection(col.name).find().toArray();
    }
  }
  await client.close();
  if (!Object.keys(databases).length) throw new Error(`No marlytics_* databases found at ${mask(from)}.`);
  console.log(`Source: ${mask(from)}`);
  return { databases, fromExport: false };
}

async function main() {
  const env = readEnvFile();
  const to = arg('--to') || process.env.MONGO_URI || env.MONGO_URI;
  if (!to) throw new Error('Give the destination with --to "<mongodb-uri>".');
  if (!/^mongodb(\+srv)?:\/\//.test(to)) throw new Error('--to must be a mongodb:// or mongodb+srv:// connection string.');

  const { databases, fromExport } = await loadSource();
  const keyB64 = process.env.ENCRYPTION_KEY || env.ENCRYPTION_KEY;
  if (fromExport && !keyB64) throw new Error('ENCRYPTION_KEY not found. Run "npm run keys" first.');
  const key = keyB64 ? Buffer.from(keyB64, 'base64') : null;

  console.log(`Target: ${mask(to)}`);
  const target = await MongoClient.connect(to, { serverSelectionTimeoutMS: 15000 });
  await target.db('admin').command({ ping: 1 });
  console.log('Connected to target.\n');

  let inserted = 0, existing = 0;
  for (const [dbName, collections] of Object.entries(databases)) {
    for (const [colName, docsIn] of Object.entries(collections)) {
      if (SKIP.has(colName)) continue;
      let docs = docsIn;
      if (fromExport && colName === 'channel_accounts') {
        // Re-encrypt channel tokens with this machine's ENCRYPTION_KEY so the channel service can read them.
        docs = docs.map(({ tokenPlain, ...d }) => ({ ...d, tokenCipher: tokenPlain ? encrypt(tokenPlain, key, d._id) : '' }));
      }
      let added = 0;
      if (docs.length) {
        try {
          const r = await target.db(dbName).collection(colName).insertMany(docs, { ordered: false });
          added = r.insertedCount;
        } catch (e) {
          if (!(e instanceof MongoBulkWriteError)) throw e;
          const errs = Array.isArray(e.writeErrors) ? e.writeErrors : [e.writeErrors];
          if (errs.some((w) => w.code !== 11000)) throw e;
          added = e.result?.insertedCount ?? docs.length - errs.length;
        }
      }
      inserted += added; existing += docs.length - added;
      console.log(`  ${dbName}.${colName}`.padEnd(48), `${added} added`, docs.length - added ? `(${docs.length - added} already there)` : '');
    }
  }
  await target.close();
  if (arg('--to')) saveMongoUri(arg('--to'));
  console.log(`\nDone: ${inserted} documents added, ${existing} were already in the target.`);
  console.log('Start the API with "npm run dev". It now uses the target database, so data survives restarts.');
}

main().catch((e) => { console.error('\nMigration failed: ' + String(e.message).replace(/\/\/[^@\s]*@/g, '//****@')); process.exit(1); });
