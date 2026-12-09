const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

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
const upsertSetting = db.prepare(`
  INSERT INTO app_settings (setting_key, setting_value, updated_at)
  VALUES (?, ?, CURRENT_TIMESTAMP)
  ON CONFLICT(setting_key) DO UPDATE SET
    setting_value = excluded.setting_value,
    updated_at = CURRENT_TIMESTAMP
`);

function getSetting(key) {
  const row = selectSetting.get(key);
  if (!row) return undefined;
  try {
    return JSON.parse(row.setting_value);
  } catch (error) {
    console.error(`Invalid database setting: ${key}`, error);
    return undefined;
  }
}

function setSetting(key, value) {
  upsertSetting.run(key, JSON.stringify(value));
}

module.exports = { getSetting, setSetting, databasePath };
