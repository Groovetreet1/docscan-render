import { Router } from 'express';
import { requireAdmin, requireAuth } from '../auth.js';
import { BASE_FIELDS, config, getSections, setSections } from '../config.js';
import { getStoredSections, saveSections } from '../db.js';
import { ensureSheet, folderForTab, sectionLinks } from '../google.js';

const router = Router();
router.use(requireAuth);

router.get('/', (req, res) => {
  res.json({
    sections: getSections(),
    options: BASE_FIELDS,
    canEdit: req.user.role === 'admin',
  });
});

router.get('/links', async (req, res, next) => {
  try {
    const links = await sectionLinks(getSections().map((section) => section.name));
    return res.json({ links, sheetId: config.sheetId, folderId: config.driveFolderId });
  } catch (error) {
    return next(error);
  }
});

router.post('/', requireAdmin, async (req, res, next) => {
  const previous = getStoredSections() || getSections();
  try {
    setSections([...previous, req.body]);
    const name = String(req.body?.name || '').trim();
    const folderId = await folderForTab(name);
    await ensureSheet(name);
    await saveSections(getSections());
    return res.status(201).json({
      ok: true,
      section: getSections().find((section) => section.name === name),
      sections: getSections(),
      folderId,
      sheetId: config.sheetId,
    });
  } catch (error) {
    setSections(previous);
    return next(error);
  }
});

router.delete('/:name', requireAdmin, async (req, res, next) => {
  const previous = getStoredSections() || getSections();
  try {
    const name = String(req.params.name || '');
    if (previous.length <= 1) {
      return res.status(400).json({ error: { code: 'LAST_SECTION', message: 'Impossible de supprimer la dernière catégorie' } });
    }
    if (!previous.some((section) => section.name === name)) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Catégorie introuvable' } });
    }
    setSections(previous.filter((section) => section.name !== name));
    await saveSections(getSections());
    return res.json({ ok: true, sections: getSections() });
  } catch (error) {
    setSections(previous);
    return next(error);
  }
});

export default router;
