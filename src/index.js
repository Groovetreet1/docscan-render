import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import { applySettings, config, documentTabs, missingConfig, setSections } from './config.js';
import { getSettings, getStoredSections, initDb, restoreDb } from './db.js';
import { ensureSheet, initGoogle, serviceAccountEmail } from './google.js';
import adminRouter from './routes/admin.js';
import authRouter from './routes/auth.js';
import scanRouter from './routes/scan.js';
import sectionsRouter from './routes/sections.js';
import settingsRouter from './routes/settings.js';
import updateRouter from './routes/update.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.disable('x-powered-by');
app.use(cors());
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    llmProvider: config.llmProvider,
    google: {
      configured: Boolean(config.serviceAccount?.client_email && config.driveFolderId && config.sheetId),
      serviceAccountEmail: serviceAccountEmail(),
      folderId: config.driveFolderId,
      sheetId: config.sheetId,
      tab: config.sheetTab,
    },
    missing: missingConfig(),
  });
});

app.use('/api/auth', authRouter);
app.use('/api/admin', adminRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/sections', sectionsRouter);
app.use('/api/update', updateRouter);
app.use('/api', scanRouter);

const distDir = path.resolve(here, '../../frontend/dist');
if (fs.existsSync(path.join(distDir, 'index.html'))) {
  app.use(express.static(distDir));
  app.get('*', (req, res) => res.sendFile(path.join(distDir, 'index.html')));
}

app.use((error, req, res, next) => {
  void next;
  console.error('[erreur]', error.message);
  if (error.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'BAD_JSON', message: 'JSON invalide' } });
  }
  if (error.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: { code: 'FILE_TOO_LARGE', message: 'Fichier trop volumineux' } });
  }
  return res.status(500).json({
    error: { code: 'INTERNAL', message: error.message || 'Erreur interne' },
  });
});

initGoogle();
await restoreDb();
initDb();
applySettings(getSettings());
const storedSections = getStoredSections();
if (storedSections) {
  try {
    setSections(storedSections);
  } catch (error) {
    console.warn('[sections] configuration invalide, défaut utilisé:', error.message);
  }
}

Promise.all(documentTabs().map((tab) => ensureSheet(tab)))
  .then(() => console.log('[google] feuilles prêtes'))
  .catch((error) => console.warn('[google] initialisation feuille impossible:', error.message));

app.listen(config.port, () => {
  console.log(`[docscanner] API http://localhost:${config.port}`);
  const missing = missingConfig();
  if (missing.length) console.warn('[config] manquant:', missing.join(', '));
});
