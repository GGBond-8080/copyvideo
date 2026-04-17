// Build a signed .crx for direct distribution.
//
// Uses Chrome's built-in `--pack-extension` switch, which produces the
// modern CRX v3 format (what current Chrome actually verifies). The private
// key is generated on first run and stashed at `.keys/extension.pem` — keep
// that file safe: every future build MUST reuse it, otherwise Chrome will
// treat the upgrade as a different extension and refuse to update.
//
// Usage:
//   node bash-scripts/pack-crx.mjs          (assumes dist/ is already built)
//   pnpm pack:crx                           (builds first, then packs)
//
// Override Chrome path: CHROME_EXE="C:\\path\\to\\chrome.exe" node ...

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, statSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const distDir = resolve(root, 'dist');
const outDir = resolve(root, 'dist-crx');
const keysDir = resolve(root, '.keys');
const keyPath = resolve(keysDir, 'extension.pem');

if (!existsSync(distDir)) {
  console.error('❌ dist/ not found. Run `pnpm build` first (or use `pnpm pack:crx`).');
  process.exit(1);
}

const manifestPath = resolve(distDir, 'manifest.json');
if (!existsSync(manifestPath)) {
  console.error('❌ dist/manifest.json not found. The build is incomplete.');
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const version = manifest.version || '0.0.0';
// Keep ASCII + Chinese (the manifest name is usually Chinese here);
// squash the rest. Fall back to a stable slug if the name sanitizes empty.
const slug =
  (manifest.name || '')
    .replace(/[^\w.\-\u4e00-\u9fff]+/gu, '')
    .replace(/^_+|_+$/g, '') || 'copyvideo';
const name = slug;

mkdirSync(outDir, { recursive: true });
mkdirSync(keysDir, { recursive: true });

const CHROME =
  process.env.CHROME_EXE ||
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
if (!existsSync(CHROME)) {
  console.error(`❌ Chrome not found at: ${CHROME}`);
  console.error('   Set CHROME_EXE env var or install Chrome.');
  process.exit(1);
}

const args = [`--pack-extension=${distDir}`];
const reusingKey = existsSync(keyPath);
if (reusingKey) {
  args.push(`--pack-extension-key=${keyPath}`);
  console.log('🔑 Using existing key:', keyPath);
} else {
  console.log('🔑 No key found — Chrome will generate one and it will be saved to', keyPath);
}

// Chrome writes dist.crx (+ dist.pem on first run) next to the source dir,
// i.e. at the parent of dist/.
try {
  execFileSync(CHROME, args, { stdio: 'inherit' });
} catch (e) {
  console.error('❌ Chrome --pack-extension failed:', e.message);
  process.exit(1);
}

const chromeCrx = `${distDir}.crx`;
const chromeKey = `${distDir}.pem`;

if (!existsSync(chromeCrx)) {
  console.error('❌ Expected CRX not found:', chromeCrx);
  process.exit(1);
}

// Timestamped + versioned output name.
const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
const outCrx = resolve(outDir, `${name}-v${version}-${stamp}.crx`);
renameSync(chromeCrx, outCrx);
console.log(`✅ CRX → ${outCrx} (${statSync(outCrx).size} bytes)`);

if (existsSync(chromeKey)) {
  if (reusingKey) {
    // Shouldn't happen — if we supplied the key, Chrome shouldn't output one.
    console.warn('⚠️  Chrome emitted a new key even though one was supplied; deleting duplicate.');
    renameSync(chromeKey, resolve(keysDir, `duplicate-${Date.now()}.pem`));
  } else {
    renameSync(chromeKey, keyPath);
    console.log(`🔑 Private key saved → ${keyPath}`);
    console.log('   ⚠️  BACK THIS FILE UP. All future versions must be signed with it,');
    console.log('   ⚠️  otherwise Chrome will treat the upgrade as a different extension.');
  }
}

console.log('\n分发说明（给收件人）：');
console.log('  1. 打开 chrome://extensions');
console.log('  2. 右上角开启"开发者模式"');
console.log('  3. 把 .crx 文件拖到页面上 → 确认安装');
