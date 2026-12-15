import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { config } from '../config.js';
import { requireAuth, requireAdmin } from '../auth.js';

const router = Router();
const updatesDir = path.resolve(config.dataDir, '..', 'updates');
const manifestPath = path.join(updatesDir, 'manifest.json');
const apkPath = path.join(updatesDir, 'docscan.apk');

function readManifest() {
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return null;
  }
}

router.get('/debug', (req, res) => {
  return res.json({
    cwd: process.cwd(),
    updatesDir,
    manifestExists: fs.existsSync(manifestPath),
    apkExists: fs.existsSync(apkPath),
    files: fs.existsSync(updatesDir) ? fs.readdirSync(updatesDir) : [],
  });
});

router.get('/check', (req, res) => {
  const manifest = readManifest();
  if (!manifest?.version || !fs.existsSync(apkPath)) {
    return res.json({ available: false });
  }
  return res.json({
    available: true,
    version: manifest.version,
    notes: manifest.notes || '',
    size: fs.statSync(apkPath).size,
    url: '/api/update/apk',
  });
});

router.get('/apk', (req, res) => {
  if (!fs.existsSync(apkPath)) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'APK introuvable' } });
  }
  res.set('Content-Type', 'application/vnd.android.package-archive');
  res.set('Content-Disposition', 'attachment; filename="docscan.apk"');
  return res.sendFile(apkPath);
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: (req, file, callback) => {
    if (file.fieldname !== 'apk') return callback(new Error('Champ invalide'));
    callback(null, true);
  },
});

router.post('/upload', requireAuth, requireAdmin, upload.single('apk'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: { code: 'MISSING_APK', message: 'APK manquant' } });
  }
  const version = String(req.body?.version || '').trim();
  if (!version) {
    return res.status(400).json({ error: { code: 'MISSING_VERSION', message: 'Version requise' } });
  }
  fs.mkdirSync(updatesDir, { recursive: true });
  fs.writeFileSync(apkPath, req.file.buffer);
  fs.writeFileSync(manifestPath, JSON.stringify({
    version,
    notes: String(req.body?.notes || '').trim(),
    updatedAt: new Date().toISOString(),
  }, null, 2));
  return res.json({ ok: true, version, size: req.file.buffer.length });
});

export default router;
