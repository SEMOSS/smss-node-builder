import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Check the actual installed distributions, including nested bundled copies.
// http-cache-semantics 4.3.0 is outside the reported affected range; the
// upstream advisory remains disputed and this check is not proof of a fix.
const minimums = {
  npm: '11.21.3',
  pnpm: '11.29.0',
  'brace-expansion': '5.0.11',
  'http-cache-semantics': '4.3.0',
  'ip-address': '10.3.1',
  // npm needs the tar 7 API (tar 8 breaks it); pnpm runs on tar 8.
  tar: { 7: '7.5.24', 8: '8.0.2' },
  // Per-major floors: each supported undici line has its own patched release.
  undici: { 6: '6.29.1', 7: '7.30.1', 8: '8.12.2' },
};
const found = new Set();
const globalRoot = resolve(process.argv[2] || '/usr/local/lib/node_modules');

function atLeast(version, minimum) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const actual = version.split('.').map(Number);
  const required = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (actual[i] !== required[i]) return actual[i] > required[i];
  }
  return true;
}

function inspect(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      inspect(path);
    } else if (entry.isFile() && entry.name === 'package.json') {
      const { name, version } = JSON.parse(readFileSync(path, 'utf8'));
      if (!Object.hasOwn(minimums, name)) continue;
      const floor = typeof minimums[name] === 'string'
        ? minimums[name]
        : minimums[name][version.split('.')[0]];
      if (!floor || !atLeast(version, floor)) {
        throw new Error(`${path}: ${name}@${version} is below ${floor ?? 'any supported line'}`);
      }
      found.add(name);
      console.log(`${name}@${version}: ${path}`);
    }
  }
}

inspect(join(globalRoot, 'npm'));
inspect(join(globalRoot, 'pnpm'));
for (const name of Object.keys(minimums)) {
  if (!found.has(name)) throw new Error(`Toolchain package was not verified: ${name}`);
}
