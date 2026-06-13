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
  external: ['vscode'],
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
