import { build } from 'esbuild';
await build({
  entryPoints: { app:'src/renderer.js', overlay:'src/overlay-ui.js' },
  bundle:true, platform:'browser', format:'iife', target:'chrome120',
  define:{'process.env.NODE_ENV':'"production"'},
  loader:{'.css':'text'}, minify:true, outdir:'ui',
});
