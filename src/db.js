import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { persistState, restoreState } from './google.js';
import { hashPassword } from './password.js';

let db = null;
const dbPath = path.join(config.dataDir, 'docscan.db');

/** Restaure la base depuis Drive avant de l'ouvrir (les conteneurs Render sont éphémères). */
export async function restoreDb() {
  fs.mkdirSync(config.dataDir, { recursive: true });
  await restoreState(dbPath);
}

async function persistDb() {
  try {
    await persistState(dbPath);
  } catch (error) {
    console.warn('[db] synchronisation Drive impossible:', error.message);
  }
}

function deriveKey(salt) {
  return crypto.scryptSync(config.jwtSecret || 'dev-only-change-me', salt, 32);
}

function encrypt(text) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(salt), iv);
  const encrypted = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return ['enc', salt.toString('base64'), iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join(':');
}

function decrypt(value) {
  if (!value) return '';
  if (!String(value).startsWith('enc:')) return String(value);
  const [, saltB64, ivB64, tagB64, dataB64] = String(value).split(':');
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      deriveKey(Buffer.from(saltB64, 'base64')),
      Buffer.from(ivB64, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export function initDb() {
  fs.mkdirSync(config.dataDir, { recursive: true });
  db = new DatabaseSync(dbPath);

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'user')),
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      drive_folder_id TEXT NOT NULL DEFAULT '',
      sheet_id TEXT NOT NULL DEFAULT '',
      sheet_tab TEXT NOT NULL DEFAULT '',
      gemini_model TEXT NOT NULL DEFAULT '',
      gemini_api_key TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
  `);

  const columns = db.prepare('PRAGMA table_info(settings)').all().map((column) => column.name);
  if (!columns.includes('sections_json')) {
    db.exec("ALTER TABLE settings ADD COLUMN sections_json TEXT NOT NULL DEFAULT ''");
  }

  const adminCount = db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get().count;
  if (adminCount === 0 && config.adminEmail && config.adminPassword) {
    db.prepare('INSERT INTO users (email, password_hash, role, active, created_at) VALUES (?, ?, ?, 1, ?)')
      .run(config.adminEmail, hashPassword(config.adminPassword), 'admin', new Date().toISOString());
    console.log(`[auth] admin créé: ${config.adminEmail}`);
  }

  if (!db.prepare('SELECT id FROM settings WHERE id = 1').get()) {
    db.prepare('INSERT INTO settings (id, updated_at) VALUES (1, ?)').run(new Date().toISOString());
  }

  return db;
}

function need() {
  if (!db) throw new Error('Base de données non initialisée');
  return db;
}

export function getSettings() {
  const row = need().prepare('SELECT * FROM settings WHERE id = 1').get();
  if (!row) return null;
  return { ...row, gemini_api_key: decrypt(row.gemini_api_key) };
}

export async function saveSettings(values) {
  const current = getSettings();
  const next = {
    drive_folder_id: values.drive_folder_id ?? current.drive_folder_id,
    sheet_id: values.sheet_id ?? current.sheet_id,
    sheet_tab: values.sheet_tab ?? current.sheet_tab,
    gemini_model: values.gemini_model ?? current.gemini_model,
    gemini_api_key: values.gemini_api_key === undefined ? current.gemini_api_key : values.gemini_api_key,
  };

  need().prepare(`
    UPDATE settings SET
      drive_folder_id = ?, sheet_id = ?, sheet_tab = ?, gemini_model = ?,
      gemini_api_key = ?, updated_at = ?
    WHERE id = 1
  `).run(
    next.drive_folder_id,
    next.sheet_id,
    next.sheet_tab,
    next.gemini_model,
    encrypt(next.gemini_api_key || ''),
    new Date().toISOString(),
  );
  await persistDb();
  return getSettings();
}

export function getStoredSections() {
  const raw = need().prepare('SELECT sections_json FROM settings WHERE id = 1').get()?.sections_json;
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function saveSections(sections) {
  need().prepare('UPDATE settings SET sections_json = ?, updated_at = ? WHERE id = 1')
    .run(JSON.stringify(sections), new Date().toISOString());
  await persistDb();
  return getStoredSections();
}

export function listUsers() {
  return need().prepare('SELECT id, email, role, active, created_at FROM users ORDER BY id').all();
}

export function findUserByEmail(email) {
  return need().prepare('SELECT * FROM users WHERE email = ?').get(String(email).toLowerCase());
}

export function findUserById(id) {
  return need().prepare('SELECT id, email, role, active FROM users WHERE id = ?').get(id);
}

export async function createUser(email, password, role = 'user') {
  const result = need().prepare(
    'INSERT INTO users (email, password_hash, role, active, created_at) VALUES (?, ?, ?, 1, ?)',
  ).run(String(email).toLowerCase(), hashPassword(password), role === 'admin' ? 'admin' : 'user', new Date().toISOString());
  await persistDb();
  return findUserById(Number(result.lastInsertRowid));
}

export async function updateUser(id, values) {
  const current = findUserById(id);
  if (!current) return null;
  const active = values.active === undefined ? current.active : (values.active ? 1 : 0);
  const role = values.role || current.role;
  const passwordHash = values.password ? hashPassword(values.password) : null;

  need().prepare('UPDATE users SET email = ?, active = ?, role = ?, password_hash = COALESCE(?, password_hash) WHERE id = ?')
    .run(values.email || current.email, active, role, passwordHash, id);
  await persistDb();
  return findUserById(id);
}

export async function deleteUser(id) {
  const removed = need().prepare('DELETE FROM users WHERE id = ?').run(id).changes > 0;
  if (removed) await persistDb();
  return removed;
}
