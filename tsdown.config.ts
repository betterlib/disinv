import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/**/*.ts', '!src/**/*.test.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  unbundle: true,
  deps: { neverBundle: true },
  // Node >= 20 is the supported floor. The SQLite store needs Node >= 22.13.
  target: 'node20',
  platform: 'node',
})
