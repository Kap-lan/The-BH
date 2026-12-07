import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'the-bh-tests-'));

try {
  await build({
    entryPoints: [
      'src/crypto.ts',
      'src/dashboard.ts',
      'src/db.ts',
      'src/index.ts',
      'src/sms.ts',
      'src/zra.ts',
    ],
    outdir: outDir,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outExtension: { '.js': '.mjs' },
    sourcemap: false,
    logLevel: 'silent',
  });

  const testFiles = [
    'scripts/split-sql.test.mjs',
    'tests/unit.test.mjs',
    'tests/api.test.mjs',
    'tests/schema-db.test.mjs',
  ];

  const result = spawnSync(process.execPath, ['--test', ...testFiles], {
    stdio: 'inherit',
    env: { ...process.env, BH_TEST_BUILD_DIR: outDir },
  });

  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
