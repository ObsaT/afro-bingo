const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { Pool } = require('pg');

const defaultPath = path.join(__dirname, 'data', 'app.sqlite');
const databasePath = path.resolve(process.env.DATABASE_PATH || defaultPath);
fs.mkdirSync(path.dirname(databasePath), { recursive: true });

// When enabling a persistent mount, preserve an existing local SQLite database
// on the first boot if the mounted path is still empty.
if (process.env.DATABASE_PATH && databasePath !== path.resolve(defaultPath) && !fs.existsSync(databasePath) && fs.existsSync(defaultPath)) {
  for (const suffix of ['', '-wal', '-shm']) {
    const source = `${defaultPath}${suffix}`;
    if (fs.existsSync(source)) fs.copyFileSync(source, `${databasePath}${suffix}`);
  }
  console.info(`Migrated existing SQLite database to ${databasePath}`);
}

const db = new DatabaseSync(databasePath);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS app_settings (
    setting_key TEXT PRIMARY KEY,
    setting_value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

const selectSetting = db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?');
const selectAllSettings = db.prepare('SELECT setting_key, setting_value FROM app_settings');
const upsertSetting = db.prepare(`
  INSERT INTO app_settings (setting_key, setting_value, updated_at)
  VALUES (?, ?, CURRENT_TIMESTAMP)
  ON CONFLICT(setting_key) DO UPDATE SET
    setting_value = excluded.setting_value,
    updated_at = CURRENT_TIMESTAMP
`);

const memoryCache = new Map();
// Seed memory cache from local SQLite immediately
for (const row of selectAllSettings.all()) {
  try {
    memoryCache.set(row.setting_key, JSON.parse(row.setting_value));
  } catch (e) {
    console.error(`Invalid SQLite setting: ${row.setting_key}`, e);
  }
}

// Optional PostgreSQL backing store (survives Render Free Tier redeploys & code updates!)
let pgPool = null;
let pgReady = false;
const writeQueues = new Map();

function createPgPool() {
  const connStr = process.env.DATABASE_URL;
  if (!connStr) return null;
  const needsSsl =
    !/localhost|127\.0\.0\.1/i.test(connStr) ||
    /sslmode=require/i.test(connStr) ||
    process.env.NODE_ENV === 'production';
  return new Pool({
    connectionString: connStr,
    ssl: needsSsl ? { rejectUnauthorized: false } : false,
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });
}

async function init() {
  if (!process.env.DATABASE_URL) {
    const mode = getStorageStatus().mode;
    if (mode === 'ephemeral_local' && process.env.RENDER) {
      console.warn(
        '⚠️ [Database] Running on Render WITHOUT DATABASE_URL or a Persistent Disk! ' +
          'Data in app.sqlite will be reset on code updates/redeploys. Set DATABASE_URL (PostgreSQL) in Render Environment Variables.'
      );
    } else {
      console.info(`✅ [Database] Using ${mode} (${databasePath})`);
    }
    return;
  }

  try {
    pgPool = createPgPool();
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS app_settings (
        setting_key TEXT PRIMARY KEY,
        setting_value TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const { rows } = await pgPool.query('SELECT setting_key, setting_value FROM app_settings');
    if (rows.length > 0) {
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.setting_value);
          memoryCache.set(row.setting_key, parsed);
          upsertSetting.run(row.setting_key, row.setting_value);
        } catch (e) {
          console.error(`Invalid PostgreSQL setting: ${row.setting_key}`, e);
        }
      }
      console.info(`✅ [Database] Loaded ${rows.length} persistent state records from PostgreSQL.`);
    } else if (memoryCache.size > 0) {
      // First-time migration: push any existing local SQLite settings up to PostgreSQL
      for (const [k, v] of memoryCache.entries()) {
        await pgPool.query(
          `INSERT INTO app_settings (setting_key, setting_value, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
          [k, JSON.stringify(v)]
        );
      }
      console.info(`✅ [Database] Migrated ${memoryCache.size} records from SQLite to PostgreSQL.`);
    } else {
      console.info('✅ [Database] Connected to fresh PostgreSQL persistent store.');
    }

    pgReady = true;
  } catch (err) {
    console.error('❌ [Database] PostgreSQL connection failed, falling back to SQLite:', err.message);
    pgReady = false;
  }
}

function schedulePgWrite(key, serializedValue) {
  if (!pgPool || !pgReady) return;
  const prev = writeQueues.get(key) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() =>
      pgPool.query(
        `INSERT INTO app_settings (setting_key, setting_value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
        [key, serializedValue]
      )
    )
    .catch((err) => {
      console.error(`❌ [Database] Failed persisting key "${key}" to PostgreSQL:`, err.message);
    });
  writeQueues.set(key, next);
}

async function flush() {
  if (writeQueues.size > 0) {
    await Promise.allSettled(Array.from(writeQueues.values()));
  }
}

function getSetting(key) {
  if (memoryCache.has(key)) {
    return memoryCache.get(key);
  }
  const row = selectSetting.get(key);
  if (!row) return undefined;
  try {
    const parsed = JSON.parse(row.setting_value);
    memoryCache.set(key, parsed);
    return parsed;
  } catch (error) {
    console.error(`Invalid database setting: ${key}`, error);
    return undefined;
  }
}

function setSetting(key, value) {
  const serialized = JSON.stringify(value);
  memoryCache.set(key, value);
  upsertSetting.run(key, serialized);
  schedulePgWrite(key, serialized);
}

function getStorageStatus() {
  let mode = 'ephemeral_local';
  if (pgReady) {
    mode = 'postgres';
  } else if (process.env.DATABASE_PATH && databasePath !== path.resolve(defaultPath)) {
    mode = 'persistent_disk';
  }
  return {
    mode,
    pgConnected: pgReady,
    databaseUrlConfigured: Boolean(process.env.DATABASE_URL),
    databasePath: pgReady ? 'PostgreSQL (DATABASE_URL)' : databasePath,
    isRender: Boolean(process.env.RENDER),
  };
}

function exportAllSettings() {
  const snapshot = {};
  for (const [k, v] of memoryCache.entries()) {
    snapshot[k] = v;
  }
  return {
    exportedAt: new Date().toISOString(),
    storageMode: getStorageStatus().mode,
    data: snapshot,
  };
}

function importAllSettings(dataObj) {
  if (!dataObj || typeof dataObj !== 'object') {
    throw new Error('Invalid backup payload');
  }
  const payload = dataObj.data && typeof dataObj.data === 'object' ? dataObj.data : dataObj;
  const allowedKeys = [
    'users',
    'agents',
    'payment_methods',
    'transactions',
    'verified_receipts',
    'game_settings',
    'withdrawal_cut_percent',
  ];
  let importedCount = 0;
  for (const key of allowedKeys) {
    if (payload[key] !== undefined) {
      setSetting(key, payload[key]);
      importedCount++;
    }
  }
  return importedCount;
}

module.exports = {
  init,
  flush,
  getSetting,
  setSetting,
  getStorageStatus,
  exportAllSettings,
  importAllSettings,
  databasePath,
};
