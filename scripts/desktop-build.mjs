// Builds Lain I/O Desktop (docs/PLAN-desktop.md §9): the app's web export, lain-server as one
// binary (Bun) with the network settings baked in, then the Tauri bundle (.app and .dmg).
//
//   npm run desktop:build            everything
//   node scripts/desktop-build.mjs server   only the lain-server binary
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = (cmd) => execSync(cmd, { cwd: root, stdio: 'inherit' });
const triple = execSync('rustc -vV', { encoding: 'utf8' }).match(/host: (\S+)/)[1];

// The relays and moderation keys the app is built with (.env), baked into lain-server.
const env = Object.fromEntries(fs.readFileSync(path.join(root, '.env'), 'utf8').split('\n')
  .map((l) => /^\s*(EXPO_PUBLIC_[A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2].replace(/^["']|["']$/g, '')]));

function server() {
  const out = path.join(root, 'desktop/src-tauri/binaries', `lain-server-${triple}`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  run(`bun build server/index.ts --compile --minify --target=bun --outfile "${out}" --define '__LAIN_BUILD_ENV__=${JSON.stringify(env).replace(/'/g, "'\\''")}'`);
}

const what = process.argv[2] ?? 'all';
if (what === 'server' || what === 'all') server();
if (what === 'all') {
  run('npx expo export -p web --output-dir desktop/web-dist');
  run('npx tauri build --config desktop/src-tauri/tauri.conf.json');
}
