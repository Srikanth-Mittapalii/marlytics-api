#!/usr/bin/env node
/* Creates local development secrets in ./keys (git-ignored). Production secrets come from your secret manager. */
const { generateKeyPairSync, randomBytes } = require('node:crypto');
const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const dir = join(process.cwd(), 'keys');
mkdirSync(dir, { recursive: true });
const priv = join(dir, 'jwt-private.pem');
if (existsSync(priv) && !process.argv.includes('--force')) {
  console.log('keys/ already exists. Use --force to regenerate (this signs everyone out).');
  process.exit(0);
}
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
writeFileSync(priv, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
writeFileSync(join(dir, 'jwt-public.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
writeFileSync(
  join(dir, 'dev.env'),
  [`INTERNAL_API_KEY=${randomBytes(32).toString('base64url')}`, `ENCRYPTION_KEY=${randomBytes(32).toString('base64')}`, ''].join('\n'),
  { mode: 0o600 }
);
console.log('Wrote keys/jwt-private.pem, keys/jwt-public.pem and keys/dev.env');
