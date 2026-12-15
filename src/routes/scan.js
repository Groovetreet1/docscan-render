import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { DOCUMENT_TABS, config, fieldsFor, normalizeTab } from '../config.js';
import { extractFields } from '../llm.js';
import { appendRow, deleteFileEntry, downloadFile, ensureSheet, getFileFromRow, getRows, listFiles, readFields, updateFields, uploadPdf } from '../google.js';
import { requireAuth } from '../auth.js';
import { enhancePhotoWithGemini } from '../enhance.js';

const router = Router();
router.use(requireAuth);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadBytes, files: 4 },
  fileFilter: (req, file, callback) => {
    if (file.fieldname === 'pdf') {
      if (file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname)) return callback(null, true);
      return callback(new Error('Le fichier PDF est invalide'));
    }
    if (file.fieldname === 'cover' || file.fieldname === 'image') {
      if (/^image\//.test(file.mimetype)) return callback(null, true);
      return callback(new Error('La page d apercu doit etre une image'));
    }
    return callback(new Error('Champ de fichier inattendu'));
  },
});

const coverOnly = upload.fields([{ name: 'cover', maxCount: 1 }]);
const imageOnly = upload.single('image');

const pdfOnly = upload.fields([{ name: 'pdf', maxCount: 1 }]);

function safeFileName(value) {
  const cleaned = String(value || 'document')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[<>:"\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || 'document';
}

const FIELD_LABELS = {
  title: 'Titre',
  date: 'Date',
  montant: 'Montant',
  facture: 'N° facture',
  fournisseur: 'Fournisseur',
  client: 'Client',
  banque: 'Banque',
  beneficiaire: 'Bénéficiaire',
  mois: 'Mois',
  intituleTiers: 'Intitulé tiers',
};

function amountNumber(value) {
  const clean = String(value || '').replace(/[\s\u00a0]/g, '').replace(',', '.');
  const match = clean.match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : null;
}

/** Cherche un doublon déjà enregistré et explique la différence. */
async function findDuplicate(tab, values, fileName) {
  const fields = fieldsFor(tab);
  const nameIndex = 1 + fields.length;
  const amountIndex = fields.indexOf('montant') + 1;
  const dateIndex = fields.indexOf('date') + 1;

  try {
    const rows = await getRows(tab);
    for (const entry of rows) {
      const old = entry.values || [];
      const matches = [];
      if (String(old[nameIndex] || '').trim() === fileName) matches.push('même nom de fichier');

      const oldAmount = amountNumber(old[amountIndex]);
      const newAmount = amountNumber(values[amountIndex]);
      if (oldAmount !== null && newAmount !== null && oldAmount === newAmount) {
        matches.push(`même montant (${newAmount})`);
      }
      if (dateIndex > 0 && String(old[dateIndex] || '').trim() && String(old[dateIndex]).trim() === String(values[dateIndex] || '').trim()) {
        matches.push(`même date (${values[dateIndex]})`);
      }
      if (!matches.length) continue;

      const differences = [];
      fields.forEach((field, index) => {
        const before = String(old[1 + index] || '').trim();
        const after = String(values[1 + index] || '').trim();
        if (before !== after) {
          differences.push(`${FIELD_LABELS[field] || field} : « ${before || '—'} » / « ${after || '—'} »`);
        }
      });
      const oldName = String(old[nameIndex] || '').trim();
      if (oldName && oldName !== fileName) {
        differences.push(`nom de fichier : « ${oldName} » / « ${fileName} »`);
      }

      return {
        row: entry.row,
        comment: `Doublon probable avec ligne ${entry.row}. Points communs : ${matches.join(', ')}. Différences : ${differences.join(' ; ') || 'aucune'}.`,
      };
    }
  } catch (error) {
    console.warn('[doublons] lecture impossible:', error.message);
  }
  return null;
}

function nowForSheet() {
  // L'apostrophe force Google Sheets a garder l'horodatage comme texte
  // (sinon USER_ENTERED le convertit en numero de date Excel).
  return `'${new Date().toISOString().replace('T', ' ').slice(0, 16)}`;
}

function field(body, name) {
  return body?.[name] === undefined ? '' : String(body[name]).trim();
}

/** Etape 1 : analyse sans ecriture dans Drive/Sheets. */
router.post('/extract', coverOnly, async (req, res, next) => {
  try {
    const cover = req.files?.cover?.[0];
    if (!cover) {
      return res.status(400).json({ error: { code: 'MISSING_COVER', message: 'Image manquante' } });
    }
    return res.json(await extractFields(cover.buffer, cover.mimetype, normalizeTab(req.body?.sheetTab)));
  } catch (error) {
    return next(error);
  }
});

/** Télécharge le PDF d'une ligne, directement depuis Drive. */
router.get('/files/:tab/:row/content', async (req, res, next) => {
  try {
    const { tab, row } = req.params;
    const rowNumber = Number(row);
    if (!DOCUMENT_TABS.includes(tab) || !Number.isInteger(rowNumber) || rowNumber < 2) {
      return res.status(400).json({ error: { code: 'BAD_ROW', message: 'Ligne invalide' } });
    }
    const file = await getFileFromRow(tab, rowNumber);
    if (!file.fileId) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Lien Drive introuvable' } });
    }
    const bytes = await downloadFile(file.fileId);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="${file.name.replace(/"/g, '')}"`);
    return res.send(bytes);
  } catch (error) {
    return next(error);
  }
});

/** Supprime une ligne de la feuille et le PDF Drive correspondant. */
router.delete('/files/:tab/:row', async (req, res, next) => {
  try {
    const { tab, row } = req.params;
    const rowNumber = Number(row);
    if (!DOCUMENT_TABS.includes(tab) || !Number.isInteger(rowNumber) || rowNumber < 2) {
      return res.status(400).json({ error: { code: 'BAD_ROW', message: 'Ligne invalide' } });
    }
    return res.json({ ok: true, deleted: await deleteFileEntry(tab, rowNumber) });
  } catch (error) {
    return next(error);
  }
});

/** Bibliothèque : tous les fichiers de la feuille, par onglet. */
router.get('/files', async (req, res, next) => {
  try {
    return res.json({ files: await listFiles() });
  } catch (error) {
    return next(error);
  }
});

/** Recadrage + nettoyage automatique d'une photo via Gemini. */
router.post('/enhance', imageOnly, async (req, res, next) => {
  try {
    const image = req.file;
    if (!image) {
      return res.status(400).json({ error: { code: 'MISSING_IMAGE', message: 'Image manquante' } });
    }
    const enhanced = await enhancePhotoWithGemini(image.buffer, image.mimetype);
    if (!enhanced) {
      return res.status(422).json({ error: { code: 'ENHANCE_FAILED', message: 'Gemini image indisponible' } });
    }
    res.set('Content-Type', 'image/jpeg');
    res.set('X-Enhanced-By', 'gemini');
    return res.send(enhanced);
  } catch (error) {
    return next(error);
  }
});

/** Analyse d'un PDF deja existant (Gemini accepte application/pdf en entree). */
router.post('/extract-pdf', pdfOnly, async (req, res, next) => {
  try {
    const pdfFile = req.files?.pdf?.[0];
    if (!pdfFile) {
      return res.status(400).json({ error: { code: 'MISSING_PDF', message: 'PDF manquant' } });
    }
    if (config.llmProvider !== 'gemini') {
      return res.status(400).json({
        error: { code: 'PDF_NEEDS_GEMINI', message: 'L extraction de PDF nécessite le provider Gemini' },
      });
    }
    return res.json(await extractFields(pdfFile.buffer, 'application/pdf', normalizeTab(req.body?.sheetTab)));
  } catch (error) {
    return next(error);
  }
});

/** Etape 2 : apres correction, upload PDF + ligne dans la feuille. */
router.post(
  '/scan',
  upload.fields([
    { name: 'pdf', maxCount: 1 },
    { name: 'cover', maxCount: 1 },
  ]),
  async (req, res, next) => {
    try {
      const pdfFile = req.files?.pdf?.[0];
      const coverFile = req.files?.cover?.[0];

      if (!pdfFile) {
        return res.status(400).json({ error: { code: 'MISSING_PDF', message: 'PDF manquant' } });
      }

      const fromPdf = String(req.body?.sourcePdf || '') === 'true';
      const tab = normalizeTab(req.body?.sheetTab);
      if (!coverFile && !fromPdf) {
        return res.status(400).json({ error: { code: 'MISSING_COVER', message: 'Image de la premiere page manquante' } });
      }

      const reviewed = {
        title: field(req.body, 'title'),
        date: field(req.body, 'date'),
        montant: field(req.body, 'montant'),
        facture: field(req.body, 'facture'),
        fournisseur: field(req.body, 'fournisseur'),
        client: field(req.body, 'client'),
        banque: field(req.body, 'banque'),
        beneficiaire: field(req.body, 'beneficiaire'),
        mois: field(req.body, 'mois'),
        intituleTiers: field(req.body, 'intituleTiers'),
      };

      // Si l'interface n'a pas envoyé de titre, on tente l'extraction (secours).
      let extracted = null;
      if (!reviewed.title && coverFile) {
        extracted = await extractFields(coverFile.buffer, coverFile.mimetype, tab);
        reviewed.title = extracted.title || path.parse(pdfFile.originalname).name;
        reviewed.date = reviewed.date || extracted.date || '';
        reviewed.montant = reviewed.montant || extracted.montant || '';
        reviewed.facture = reviewed.facture || extracted.facture || '';
        reviewed.fournisseur = reviewed.fournisseur || extracted.fournisseur || '';
        reviewed.client = reviewed.client || extracted.client || '';
        reviewed.banque = reviewed.banque || extracted.banque || '';
        reviewed.beneficiaire = reviewed.beneficiaire || extracted.beneficiaire || '';
        reviewed.mois = reviewed.mois || extracted.mois || '';
        reviewed.intituleTiers = reviewed.intituleTiers || extracted.intituleTiers || '';
      }

      const hadTitle = Boolean(reviewed.title);
      if (!reviewed.title) reviewed.title = path.parse(pdfFile.originalname).name || 'document';
      const originalName = String(req.body?.originalName || '').trim();
      // Le nom du PDF suit toujours le titre + la date (y compris pour le scanner).
      const baseName = hadTitle
        ? safeFileName(reviewed.title)
        : safeFileName(path.parse(originalName || pdfFile.originalname).name);
      const fileName = `${baseName}${reviewed.date ? ` - ${reviewed.date}` : ''}.pdf`;
      const confidence = extracted?.confidence || 'reviewed';
      const needsReview = extracted ? extracted.needsReview : false;

      const drive = await uploadPdf(pdfFile.buffer, fileName, tab);
      await ensureSheet(tab);
      const values = [
        nowForSheet(),
        ...fieldsFor(tab).map((name) => reviewed[name] || ''),
        fileName,
        drive.webViewLink,
        confidence,
        needsReview ? 'A verifier' : 'OK',
      ];
      const duplicate = await findDuplicate(tab, values, fileName);
      if (duplicate) values[values.length - 2] = 'Doublon?';
      values.push(duplicate ? duplicate.comment : 'Aucun doublon détecté');
      const sheet = await appendRow(values, tab);

      return res.status(201).json({
        ok: true,
        ...reviewed,
        confidence,
        needsReview,
        extractionError: extracted?.error || null,
        duplicate,
        file: { name: fileName, url: drive.webViewLink, id: drive.id },
        sheet: { row: sheet.row, tab },
      });
    } catch (error) {
      return next(error);
    }
  },
);

/** Corrections apres envoi : colonnes B a G de l'onglet concerne. */
router.patch('/entry/:row', async (req, res, next) => {
  try {
    const row = Number(req.params.row);
    if (!Number.isInteger(row) || row < 2) {
      return res.status(400).json({ error: { code: 'BAD_ROW', message: 'Ligne invalide' } });
    }

    const tab = normalizeTab(req.body?.sheetTab);
    const current = await readFields(row, tab);
    const provided = (name) => (req.body?.[name] === undefined ? current[name] : String(req.body[name]).trim());
    const values = {
      title: provided('title') || current.title,
      date: provided('date') || current.date,
      montant: provided('montant'),
      facture: provided('facture'),
      fournisseur: provided('fournisseur'),
      client: provided('client'),
      banque: provided('banque'),
      beneficiaire: provided('beneficiaire'),
      mois: provided('mois'),
      intituleTiers: provided('intituleTiers'),
    };
    await updateFields(row, values, tab);
    return res.json({ ok: true, row, tab, ...values });
  } catch (error) {
    return next(error);
  }
});

export default router;
