// Runs real PostgreSQL in memory through PGlite. No network, credentials, or Docker.
const { PGlite } = require('@electric-sql/pglite');
const fs = require('node:fs/promises');
const path = require('node:path');
const root = path.resolve(__dirname, '..');

async function createTestDatabase() {
  const db = await PGlite.create();
  // PGlite uses the built-in v4 generator instead of loading uuid-ossp.
  await db.exec('CREATE FUNCTION public.uuid_generate_v4() RETURNS uuid LANGUAGE sql VOLATILE AS $$ SELECT gen_random_uuid() $$');
  let currentFile;
  try {
    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations'))).filter(x => x.endsWith('.sql')).sort();
    const files = ['supabase/tests/r2_history_fixture.sql', ...migrations.map(x => 'supabase/migrations/' + x), 'supabase/proposals/r2_history.sql'];
    for (currentFile of files) {
      const sql = (await fs.readFile(path.join(root, currentFile), 'utf8')).replace('CREATE EXTENSION IF NOT EXISTS \"uuid-ossp\";', '');
      await db.exec(sql);
    }
    return db;
  } catch (error) {
    await db.close();
    throw new Error(currentFile + ': ' + error.message + (error.where ? ' [' + error.where + ']' : ''));
  }
}

async function main() {
  const db = await createTestDatabase();
  try {
    await db.exec(await fs.readFile(path.join(root, 'supabase/tests/r2_history_contract.sql'), 'utf8'));
    console.log('PASS: PostgreSQL schema, aggregate/deduplication, mirror, compaction, rollback, ownership and grants');
  } finally { await db.close(); }
}
module.exports = { createTestDatabase };
if (require.main === module) main().catch(error => { console.error(error.message); if (error.where) console.error(error.where); process.exitCode = 1; });
