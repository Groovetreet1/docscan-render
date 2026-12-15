import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '..');

/** Extrait un ID (Drive/Sheet) d'une URL ou le renvoie tel quel. */
export function idFromUrl(value) {
  if (!value) return '';
  const input = String(value).trim();

  const folderMatch = input.match(/\/folders\/([\w-]+)/);
  if (folderMatch) return folderMatch[1];

  const sheetMatch = input.match(/\/spreadsheets\/d\/([\w-]+)/);
  if (sheetMatch) return sheetMatch[1];

  const fileMatch = input.match(/\/file\/d\/([\w-]+)/);
  if (fileMatch) return fileMatch[1];

  return input.replace(/\/edit.*$/, '').replace(/^https?:\/\/\S+\//, '');
}

function loadServiceAccount() {
  const raw = (process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) return null;

  if (raw.startsWith('{')) {
    try {
      return JSON.parse(raw);
    } catch (error) {
      throw new Error(`GOOGLE_SERVICE_ACCOUNT_JSON invalide: ${error.message}`);
    }
  }

  const filePath = path.isAbsolute(raw) ? raw : path.resolve(backendDir, raw);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Fichier service account introuvable: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

const provider = (process.env.LLM_PROVIDER || 'gemini').toLowerCase();

export const config = {
  port: Number(process.env.PORT || 7101),
  maxUploadBytes: Number(process.env.MAX_UPLOAD_MB || 20) * 1024 * 1024,

  serviceAccount: loadServiceAccount(),
  // Ces 5 valeurs peuvent etre ecrasees par les reglages globaux enregistres en DB.
  driveFolderId: idFromUrl(process.env.GOOGLE_DRIVE_FOLDER_ID),
  sheetId: idFromUrl(process.env.GOOGLE_SHEET_ID),
  sheetTab: (process.env.GOOGLE_SHEET_TAB || 'Scan').trim(),
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',

  shareWithEmail: (process.env.SHARE_WITH_EMAIL || '').trim(),

  llmProvider: provider === 'openai' ? 'openai' : 'gemini',
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',

  jwtSecret: process.env.JWT_SECRET || '',
  adminEmail: (process.env.ADMIN_EMAIL || '').trim().toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || '',

  dataDir: path.resolve(backendDir, 'data'),
};

export const SHEET_HEADERS = [
  'Ajouté le',
  'Titre',
  'Date document',
  'Montant',
  'N° facture',
  'Fournisseur',
  'Client',
  'Nom fichier',
  'Lien Drive',
  'Confiance',
  'Statut',
  'Commentaire',
];

/** Applique les reglages globaux (DB) par-dessus les valeurs du .env. */
export const DOCUMENT_TABS = ['Factures', 'Banque', 'Relevé bancaire'];
export const TAB_LABELS = {
  Factures: 'Factures',
  Banque: 'Banque',
  'Relevé bancaire': 'Relevé bancaire',
};

/** Champs extraits et colonnes de chaque onglet. */
export const TAB_FIELDS = {
  Factures: ['title', 'date', 'montant', 'facture', 'fournisseur', 'client'],
  Banque: ['date', 'banque', 'beneficiaire', 'montant'],
  'Relevé bancaire': ['mois', 'banque', 'intituleTiers'],
};

const FIELD_LABELS = {
  title: 'Titre',
  date: 'Date document',
  montant: 'Montant',
  facture: 'N° facture',
  fournisseur: 'Fournisseur',
  client: 'Client',
  banque: 'Banque',
  beneficiaire: 'Bénéficiaire',
  mois: 'Mois',
  intituleTiers: 'Intitulé tiers',
};

export function fieldsFor(tab) {
  return TAB_FIELDS[tab] || TAB_FIELDS.Factures;
}

export function headersFor(tab) {
  return ['Ajouté le', ...fieldsFor(tab).map((field) => FIELD_LABELS[field]), 'Nom fichier', 'Lien Drive', 'Confiance', 'Statut', 'Commentaire'];
}

export function columnLetter(index) {
  let value = index;
  let result = '';
  while (value > 0) {
    value -= 1;
    result = String.fromCharCode(65 + (value % 26)) + result;
    value = Math.floor(value / 26);
  }
  return result;
}

export function normalizeTab(value) {
  const input = String(value || '').trim();
  return DOCUMENT_TABS.includes(input) ? input : config.sheetTab;
}

export function applySettings(settings) {
  if (!settings) return;
  if (settings.drive_folder_id) config.driveFolderId = idFromUrl(settings.drive_folder_id);
  if (settings.sheet_id) config.sheetId = idFromUrl(settings.sheet_id);
  if (settings.sheet_tab) config.sheetTab = String(settings.sheet_tab).trim();
  if (settings.gemini_api_key) config.geminiApiKey = String(settings.gemini_api_key);
  if (settings.gemini_model) config.geminiModel = String(settings.gemini_model);
}

export function missingConfig() {
  const missing = [];
  if (!config.serviceAccount?.client_email || !config.serviceAccount?.private_key) {
    missing.push('GOOGLE_SERVICE_ACCOUNT_JSON');
  }
  if (!config.driveFolderId) missing.push('GOOGLE_DRIVE_FOLDER_ID');
  if (!config.sheetId) missing.push('GOOGLE_SHEET_ID');
  if (!config.jwtSecret) missing.push('JWT_SECRET');
  if (config.llmProvider === 'gemini' && !config.geminiApiKey) missing.push('GEMINI_API_KEY');
  if (config.llmProvider === 'openai' && !config.openaiApiKey) missing.push('OPENAI_API_KEY');
  return missing;
}
