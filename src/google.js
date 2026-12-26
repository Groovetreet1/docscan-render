import fs from 'node:fs';
import { Readable } from 'node:stream';
import { google } from 'googleapis';
import { columnLetter, config, documentTabs, fieldsFor, headersFor } from './config.js';

let driveClient = null;
let sheetsClient = null;
let authClient = null;
const folderCache = {};

export function initGoogle() {
  if (!config.serviceAccount?.client_email || !config.serviceAccount?.private_key) return false;

  authClient = new google.auth.JWT({
    email: config.serviceAccount.client_email,
    key: config.serviceAccount.private_key,
    scopes: [
      'https://www.googleapis.com/auth/drive.file',
      'https://www.googleapis.com/auth/spreadsheets',
    ],
  });
  driveClient = google.drive({ version: 'v3', auth: authClient });
  sheetsClient = google.sheets({ version: 'v4', auth: authClient });
  return true;
}

/** Vérifie/Crée l'onglet et écrit la ligne d'en-tête si la feuille est vide. */
export async function ensureSheet(tabName = config.sheetTab) {
  if (!sheetsClient || !config.sheetId) return;

  const spreadsheetId = config.sheetId;
  const tab = tabName;

  const meta = await sheetsClient.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties.title',
  });
  const titles = (meta.data.sheets || []).map((sheet) => sheet.properties?.title);

  if (!titles.includes(tab)) {
    await sheetsClient.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: tab } } }] },
    });
  }

  const lastColumn = columnLetter(headersFor(tab).length);
  const header = await sheetsClient.spreadsheets.values.get({
    spreadsheetId,
    range: `${tab}!A1:${lastColumn}1`,
  });
  if (!header.data.values?.length) {
    await sheetsClient.spreadsheets.values.update({
      spreadsheetId,
      range: `${tab}!A1:${lastColumn}1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [headersFor(tab)] },
    });
  }
}

/** Un dossier par type de document dans le Shared Drive (créé si besoin). */
export async function folderForTab(tabName) {
  if (!driveClient) throw new Error('Google Drive non configuré');
  const tab = tabName || config.sheetTab;
  if (folderCache[tab]) return folderCache[tab];

  const safeTab = String(tab).replace(/'/g, "\\'");
  const list = await driveClient.files.list({
    q: `'${config.driveFolderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and name = '${safeTab}' and trashed = false`,
    corpora: 'drive',
    driveId: config.driveFolderId,
    includeItemsFromAllDrives: true,
    supportsAllDrives: true,
    fields: 'files(id,name)',
  });
  let id = list.data.files?.[0]?.id;
  if (!id) {
    const created = await driveClient.files.create({
      supportsAllDrives: true,
      requestBody: {
        name: tab,
        mimeType: 'application/vnd.google-apps.folder',
        parents: [config.driveFolderId],
      },
      fields: 'id,name',
    });
    id = created.data.id;
  }
  folderCache[tab] = id;
  return id;
}

/** Liens directs vers le dossier Drive et l'onglet de la feuille, par catégorie. */
export async function sectionLinks(names) {
  if (!sheetsClient || !config.sheetId || !driveClient) return {};
  const meta = await sheetsClient.spreadsheets.get({
    spreadsheetId: config.sheetId,
    fields: 'sheets.properties',
  });
  const gids = new Map((meta.data.sheets || []).map((sheet) => [sheet.properties?.title, sheet.properties?.sheetId]));
  const links = {};
  for (const name of names) {
    const folderId = await folderForTab(name);
    const gid = gids.get(name);
    links[name] = {
      folderUrl: `https://drive.google.com/drive/folders/${folderId}`,
      sheetUrl: `https://docs.google.com/spreadsheets/d/${config.sheetId}/edit${gid === undefined ? '' : `#gid=${gid}`}`,
    };
  }
  return links;
}

export async function uploadPdf(buffer, fileName, tabName) {
  if (!driveClient) throw new Error('Google Drive non configuré');
  const folderId = await folderForTab(tabName);

  const { data } = await driveClient.files.create({
    supportsAllDrives: true,
    requestBody: {
      name: fileName,
      parents: [folderId],
    },
    media: {
      mimeType: 'application/pdf',
      body: Readable.from([buffer]),
    },
    fields: 'id, name, webViewLink, webContentLink',
  });

  if (config.shareWithEmail && data.id) {
    try {
      await driveClient.permissions.create({
        fileId: data.id,
        sendNotificationEmail: false,
        requestBody: { type: 'user', role: 'writer', emailAddress: config.shareWithEmail },
      });
    } catch (error) {
      console.warn('[drive] partage individuel impossible:', error.message);
    }
  }

  return {
    id: data.id,
    name: data.name || fileName,
    webViewLink: data.webViewLink || `https://drive.google.com/file/d/${data.id}/view`,
    webContentLink: data.webContentLink || null,
  };
}

export async function appendRow(values, tabName = config.sheetTab) {
  if (!sheetsClient || !config.sheetId) throw new Error('Google Sheets non configuré');

  const { data } = await sheetsClient.spreadsheets.values.append({
    spreadsheetId: config.sheetId,
    range: `${tabName}!A:${columnLetter(headersFor(tabName).length)}`,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [values] },
  });

  const updatedRange = data.updates?.updatedRange || '';
  let row = null;
  const numbers = updatedRange.match(/\d+/g);
  if (numbers?.length) row = Number(numbers[numbers.length - 1]);

  // Certaines editions de l'API ne renvoient pas updatedRange : on lit la derniere ligne.
  if (!row) {
    const column = await sheetsClient.spreadsheets.values.get({
      spreadsheetId: config.sheetId,
      range: `${tabName}!A:A`,
    });
    row = column.data.values?.length || null;
  }
  return { row, updatedRange };
}

/** Toutes les lignes d'un onglet (sans l'en-tête), avec leur numéro de ligne. */
export async function getRows(tabName) {
  if (!sheetsClient || !config.sheetId) throw new Error('Google Sheets non configuré');
  const lastColumn = columnLetter(headersFor(tabName).length);
  const { data } = await sheetsClient.spreadsheets.values.get({
    spreadsheetId: config.sheetId,
    range: `${tabName}!A2:${lastColumn}`,
  });
  return (data.values || []).map((values, index) => ({ row: index + 2, values }));
}

export async function readFields(row, tabName = config.sheetTab) {
  if (!sheetsClient || !config.sheetId) throw new Error('Google Sheets non configuré');
  const fields = fieldsFor(tabName);
  const lastColumn = columnLetter(1 + fields.length);
  const { data } = await sheetsClient.spreadsheets.values.get({
    spreadsheetId: config.sheetId,
    range: `${tabName}!B${row}:${lastColumn}${row}`,
  });
  const values = data.values?.[0] || [];
  return Object.fromEntries(fields.map((field, index) => [field, values[index] || '']));
}

/** Corrige uniquement les colonnes de champs de l'onglet concerné. */
export async function updateFields(row, values, tabName = config.sheetTab) {
  if (!sheetsClient || !config.sheetId) throw new Error('Google Sheets non configuré');
  const rowNumber = Number(row);
  if (!Number.isInteger(rowNumber) || rowNumber < 2) throw new Error('Numéro de ligne invalide');

  const fields = fieldsFor(tabName);
  const lastColumn = columnLetter(1 + fields.length);
  await sheetsClient.spreadsheets.values.update({
    spreadsheetId: config.sheetId,
    range: `${tabName}!B${rowNumber}:${lastColumn}${rowNumber}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [fields.map((field) => values[field] || '')] },
  });
  return { row: rowNumber };
}

function sheetDate(value) {
  const text = String(value || '').trim();
  if (/^\d{5}$/.test(text)) {
    const date = new Date(Date.UTC(1899, 11, 30) + Number(text) * 86_400_000);
    return date.toISOString().slice(0, 10);
  }
  return text;
}

/** URL réelle des cellules d'une colonne (liens et puces de fichier Drive), indexées par ligne - 1. */
async function readLinkColumn(tab, column) {
  const { data } = await sheetsClient.spreadsheets.get({
    spreadsheetId: config.sheetId,
    ranges: [`${tab}!${column}:${column}`],
    includeGridData: true,
    fields: 'sheets.data.rowData.values(hyperlink,chipRuns)',
  });
  const rows = data.sheets?.[0]?.data?.[0]?.rowData || [];
  return rows.map((row) => {
    const cell = row.values?.[0] || {};
    return cell.hyperlink || cell.chipRuns?.[0]?.chip?.richLinkProperties?.uri || '';
  });
}

/** Liste tous les fichiers déjà enregistrés, lus directement dans la feuille. */
export async function listFiles() {
  if (!sheetsClient || !config.sheetId) throw new Error('Google Sheets non configuré');
  const files = [];

  for (const tab of documentTabs()) {
    const fields = fieldsFor(tab);
    const nameIndex = 1 + fields.length;
    const linkIndex = nameIndex + 1;
    try {
      const { data } = await sheetsClient.spreadsheets.values.get({
        spreadsheetId: config.sheetId,
        range: `${tab}!A1:${columnLetter(linkIndex + 3)}`,
      });
      const links = await readLinkColumn(tab, columnLetter(linkIndex + 1));
      const rows = (data.values || []).slice(1);
      rows.forEach((row, index) => {
        const name = row[nameIndex] || '';
        const text = String(row[linkIndex] || '');
        const url = links[index + 1] || (text.startsWith('http') ? text : '');
        if (!name && !url) return;
        const titleIndex = fields.indexOf('title');
        const dateIndex = fields.indexOf('date');
        files.push({
          id: `${tab}-${index + 2}`,
          tab,
          row: index + 2,
          name,
          url,
          title: titleIndex >= 0 ? row[1 + titleIndex] || '' : '',
          date: dateIndex >= 0 ? sheetDate(row[1 + dateIndex]) : '',
          addedAt: row[0] || '',
        });
      });
    } catch (error) {
      console.warn(`[sheets] lecture ${tab}:`, error.message);
    }
  }
  return files.sort((a, b) => String(b.addedAt).localeCompare(String(a.addedAt)));
}

/** ID du fichier Drive et nom, lus depuis une ligne de l'onglet. */
export async function getFileFromRow(tab, row) {
  const fields = fieldsFor(tab);
  const linkIndex = 2 + fields.length;
  const { data } = await sheetsClient.spreadsheets.values.get({
    spreadsheetId: config.sheetId,
    range: `${tab}!A${row}:${columnLetter(linkIndex + 1)}${row}`,
  });
  const values = data.values?.[0] || [];
  const links = await readLinkColumn(tab, columnLetter(linkIndex + 1));
  const link = links[row - 1] || String(values[linkIndex] || '');
  const match = link.match(/\/file\/d\/([\w-]+)/);
  return {
    fileId: match ? match[1] : null,
    name: String(values[1 + fields.length] || 'document.pdf'),
  };
}

export async function downloadFile(fileId) {
  if (!driveClient) throw new Error('Google Drive non configuré');
  const response = await driveClient.files.get(
    { fileId, alt: 'media', supportsAllDrives: true },
    { responseType: 'arraybuffer' },
  );
  return Buffer.from(response.data);
}

/** Supprime le PDF dans Drive et vide la ligne correspondante de la feuille. */
export async function deleteFileEntry(tab, row) {
  if (!sheetsClient || !config.sheetId) throw new Error('Google Sheets non configuré');
  const rowNumber = Number(row);
  if (!Number.isInteger(rowNumber) || rowNumber < 2) throw new Error('Numéro de ligne invalide');

  const info = await getFileFromRow(tab, rowNumber);
  if (info.fileId && driveClient) {
    try {
      await driveClient.files.update({
        fileId: info.fileId,
        requestBody: { trashed: true },
        fields: 'id,trashed',
        supportsAllDrives: true,
      });
    } catch (error) {
      console.warn('[drive] mise à la corbeille du PDF impossible:', error.message);
    }
  }

  const lastColumn = columnLetter(headersFor(tab).length);
  await sheetsClient.spreadsheets.values.clear({
    spreadsheetId: config.sheetId,
    range: `${tab}!A${rowNumber}:${lastColumn}${rowNumber}`,
  });
  return { row: rowNumber, fileId: info.fileId || null };
}

/** La base (comptes + réglages) est gardée dans Drive pour survivre aux redéploiements. */
const STATE_FILE_NAME = 'docscan-state.db';

async function findStateFile() {
  const list = await driveClient.files.list({
    q: `name = '${STATE_FILE_NAME}' and trashed = false`,
    corpora: 'drive',
    driveId: config.driveFolderId,
    includeItemsFromAllDrives: true,
    supportsAllDrives: true,
    fields: 'files(id)',
    orderBy: 'createdTime desc',
    pageSize: 20,
  });
  return list.data.files?.[0]?.id || null;
}

export async function restoreState(targetPath) {
  if (!driveClient || !config.driveFolderId) return false;
  try {
    const id = await findStateFile();
    if (!id) return false;
    const response = await driveClient.files.get(
      { fileId: id, alt: 'media', supportsAllDrives: true },
      { responseType: 'arraybuffer' },
    );
    fs.writeFileSync(targetPath, Buffer.from(response.data));
    console.log('[state] base restaurée depuis Drive');
    return true;
  } catch (error) {
    console.warn('[state] restauration impossible:', error.message);
    return false;
  }
}

export async function persistState(sourcePath) {
  if (!driveClient || !config.driveFolderId) return;
  try {
    const media = {
      mimeType: 'application/octet-stream',
      body: Readable.from([fs.readFileSync(sourcePath)]),
    };
    const id = await findStateFile();
    if (id) {
      await driveClient.files.update({ fileId: id, media, fields: 'id', supportsAllDrives: true });
    } else {
      await driveClient.files.create({
        supportsAllDrives: true,
        requestBody: { name: STATE_FILE_NAME, parents: [config.driveFolderId] },
        media,
        fields: 'id',
      });
    }
  } catch (error) {
    console.warn('[state] sauvegarde impossible:', error.message);
  }
}

export function serviceAccountEmail() {
  return authClient?.email || config.serviceAccount?.client_email || null;
}
