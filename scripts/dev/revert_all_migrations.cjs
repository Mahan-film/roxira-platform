#!/usr/bin/env node
'use strict';

/**
 * Single-process TypeORM migration reverter for scripts/dev/fresh_db_migrate.sh.
 *
 * Initializes the DataSource ONCE and loops `undoLastMigration()` until the
 * `migrations` table is empty (or `--count N` steps have been reverted),
 * eliminating 130+ repeated Node/ts-node CLI startups.
 */
require('reflect-metadata');
const path = require('node:path');

function parseArgs(argv) {
  let dsArg = 'data-source.ts';
  let maxCount = 0; // 0 => revert all remaining
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--count') {
      maxCount = Number(argv[i + 1] || '0');
      i += 1;
    } else if (!a.startsWith('-')) {
      dsArg = a;
    }
  }
  return { dsPath: path.resolve(process.cwd(), dsArg), maxCount };
}

async function main() {
  const { dsPath, maxCount } = parseArgs(process.argv.slice(2));
  const mod = require(dsPath);
  const ds = (mod && (mod.default || mod.AppDataSource)) || mod;
  if (!ds || typeof ds.initialize !== 'function') {
    throw new Error(`No TypeORM DataSource export found in ${dsPath}`);
  }

  const startedAt = Date.now();
  await ds.initialize();
  let reverted = 0;
  try {
    const hardLimit = Number(process.env.FRESH_DB_MAX_REVERTS || '1000');
    while (reverted < hardLimit) {
      if (maxCount > 0 && reverted >= maxCount) break;
      const rows = await ds.query('SELECT count(*)::int AS c FROM migrations');
      const remaining = Number(rows && rows[0] ? rows[0].c : 0);
      if (remaining === 0) break;
      await ds.undoLastMigration();
      reverted += 1;
    }

    if (maxCount === 0) {
      const check = await ds.query('SELECT count(*)::int AS c FROM migrations');
      const left = Number(check && check[0] ? check[0].c : 0);
      if (left !== 0) {
        throw new Error(`Expected 0 migrations remaining after revert, found ${left}`);
      }
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    console.log(`[fresh-db-revert] reverted ${reverted} migration(s) in ${elapsedSec}s (single process)`);
  } finally {
    if (ds.isInitialized) {
      await ds.destroy();
    }
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
