// Minimal esbuild config for a VS Code extension.
// - Bundles src/extension.ts → dist/extension.js
// - vscode module stays external (provided by the host)
// - Watch mode for dev, --production for shipping

import { build, context } from 'esbuild';
import { argv } from 'node:process';

const production = argv.includes('--production');
const watch = argv.includes('--watch');

const config = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  outfile: 'dist/extension.js',
  // web-tree-sitter's emscripten glue uses createRequire(import.meta.url) to
  // resolve sibling files at runtime. If we bundle it, import.meta.url becomes
  // dist/extension.js (or undefined under CJS), and Parser.init fails with:
  //   "filename must be a file URL... Received undefined"
  // Keeping it external means the .cjs is loaded from node_modules at runtime,
  // where its self-relative paths work correctly.
  external: ['vscode', 'web-tree-sitter'],
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
  // Quiet a noisy warning from esbuild when it tries to follow deep import chains
  // through @types-only packages.
  legalComments: 'none',
};

if (watch) {
  const ctx = await context(config);
  await ctx.watch();
  console.error('[jarbibi] esbuild watching...');
} else {
  await build(config);
}
