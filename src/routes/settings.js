import { Router } from 'express';
import { config, applySettings } from '../config.js';
import { getSettings, saveSettings } from '../db.js';
import { ensureSheet, serviceAccountEmail } from '../google.js';
import { validateGeminiKey } from '../llm.js';
import { requireAdmin, requireAuth } from '../auth.js';

const router = Router();
router.use(requireAuth);

function safeSettings() {
  const stored = getSettings();
  return {
    driveFolderId: config.driveFolderId,
    sheetId: config.sheetId,
    sheetTab: config.sheetTab,
    geminiModel: config.geminiModel,
    hasGeminiKey: Boolean(config.geminiApiKey),
    llmProvider: config.llmProvider,
    serviceAccountEmail: serviceAccountEmail(),
    updatedAt: stored?.updated_at || null,
  };
}

router.get('/', (req, res) => {
  res.json({ ...safeSettings(), canEdit: req.user.role === 'admin' });
});

router.put('/', requireAdmin, async (req, res, next) => {
  try {
    const body = req.body || {};
    const pick = (camel, upper) => (body[camel] !== undefined ? body[camel] : body[upper]);

    const values = {};
    const folder = pick('driveFolderId', 'GOOGLE_DRIVE_FOLDER_ID');
    const sheet = pick('sheetId', 'GOOGLE_SHEET_ID');
    const tab = pick('sheetTab', 'GOOGLE_SHEET_TAB');
    const model = pick('geminiModel', 'GEMINI_MODEL');
    const key = pick('geminiApiKey', 'GEMINI_API_KEY');

    if (folder !== undefined) values.drive_folder_id = String(folder).trim();
    if (sheet !== undefined) values.sheet_id = String(sheet).trim();
    if (tab !== undefined) values.sheet_tab = String(tab).trim();
    if (model !== undefined) values.gemini_model = String(model).trim();
    if (body.clearGeminiKey) values.gemini_api_key = '';
    else if (key !== undefined && String(key).trim()) values.gemini_api_key = String(key).trim();

    await saveSettings(values);
    applySettings(getSettings());
    if (body.clearGeminiKey) config.geminiApiKey = '';

    ensureSheet()
      .then(() => console.log('[google] feuille prête (réglages mis à jour)'))
      .catch((error) => console.warn('[google] feuille impossible:', error.message));

    return res.json({ ok: true, settings: safeSettings() });
  } catch (error) {
    return next(error);
  }
});

router.post('/validate-key', requireAdmin, async (req, res) => {
  const key = String(req.body?.geminiApiKey || '').trim() || config.geminiApiKey;
  const result = await validateGeminiKey(key, req.body?.geminiModel || config.geminiModel);
  res.json(result);
});

export default router;
