import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

await build({
  entryPoints: { app: 'src/renderer.js', overlay: 'src/overlay-ui.js' },
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'chrome120',
  define: {
    'process.env.NODE_ENV': '"production"',
    '__APP_VERSION__': JSON.stringify(pkg.version || '1.5.0'),
  },
  loader: { '.css': 'text' },
  minify: true,
  outdir: 'ui',
});
