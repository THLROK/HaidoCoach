/**
 * Zero-redundancy in-place updater for the portable Windows install.
 *
 * Syncs ONLY authoritative runtime files from the Git-tracked source tree into
 * `E:\HaidoCoach\resources\app` (or `HAIDO_PORTABLE_DIR`).
 * - Compares SHA-256 before copying to skip unchanged files.
 * - Verifies SHA-256 after copying (0 mismatches guaranteed).
 * - Never creates backup folders, .zip archives, or duplicate dist/ directories.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targetDir = path.resolve(process.env.HAIDO_PORTABLE_DIR || 'E:\\HaidoCoach\\resources\\app');

async function sha256(filePath) {
  const buf = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function collectManifest() {
  const files = [
    'package.json',
    'main.js',
    'icon.ico',
    'icon.png',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
    'ui/index.html',
    'ui/theme.css',
    'ui/app.js',
    'ui/overlay.html',
    'ui/overlay.js',
    'data/offline-snapshot.json.gz',
  ];
  const srcEntries = await fs.readdir(path.join(root, 'src'), { withFileTypes: true });
  for (const entry of srcEntries) {
    if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.css'))) {
      files.push(`src/${entry.name}`);
    }
  }
  return files.sort();
}

async function main() {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  if (!(await exists(targetDir))) {
    throw new Error(`Target portable app directory not found: ${targetDir}`);
  }

  const manifest = await collectManifest();
  let updated = 0;
  let unchanged = 0;
  let mismatches = 0;

  for (const rel of manifest) {
    const srcPath = path.join(root, rel);
    const dstPath = path.join(targetDir, rel);
    if (!(await exists(srcPath))) {
      console.error(`MISSING source: ${rel}`);
      mismatches += 1;
      continue;
    }
    const srcHash = await sha256(srcPath);
    const dstExists = await exists(dstPath);
    const dstHashBefore = dstExists ? await sha256(dstPath) : null;
    if (dstHashBefore === srcHash) {
      unchanged += 1;
      continue;
    }
    if (rel === 'data/offline-snapshot.json.gz' && dstExists) {
      const [srcStat, dstStat] = await Promise.all([fs.stat(srcPath), fs.stat(dstPath)]);
      if (dstStat.mtimeMs > srcStat.mtimeMs) {
        unchanged += 1;
        console.log(`  kept newer user snapshot ${rel} (${dstHashBefore.slice(0, 12)})`);
        continue;
      }
    }
    await fs.mkdir(path.dirname(dstPath), { recursive: true });
    if (dstHashBefore !== null) {
      await fs.chmod(dstPath, 0o666).catch(() => {});
    }
    const content = await fs.readFile(srcPath);
    await fs.writeFile(dstPath, content);
    const dstHashAfter = await sha256(dstPath);
    if (dstHashAfter !== srcHash) {
      console.error(`MISMATCH after copy: ${rel}`);
      mismatches += 1;
    } else {
      updated += 1;
      console.log(`  updated ${rel} (${srcHash.slice(0, 12)})`);
    }
  }

  console.log(`Sync v${pkg.version} -> ${targetDir}: updated=${updated}, unchanged=${unchanged}, mismatches=${mismatches}`);
  if (mismatches > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
