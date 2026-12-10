import { Readable } from 'node:stream';
import { google } from 'googleapis';
import { config, headersFor } from './config.js';

let driveClient = null;
let sheetsClient = null;
let authClient = null;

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

  const header = await sheetsClient.spreadsheets.values.get({
    spreadsheetId,
    range: `${tab}!A1:K1`,
  });
  if (!header.data.values?.length) {
    await sheetsClient.spreadsheets.values.update({
      spreadsheetId,
      range: `${tab}!A1:K1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [headersFor(tab)] },
    });
  }
}

export async function uploadPdf(buffer, fileName) {
  if (!driveClient) throw new Error('Google Drive non configuré');

  const { data } = await driveClient.files.create({
    supportsAllDrives: true,
    requestBody: {
      name: fileName,
      parents: [config.driveFolderId],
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
    range: `${tabName}!A:K`,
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

export async function readFields(row, tabName = config.sheetTab) {
  if (!sheetsClient || !config.sheetId) throw new Error('Google Sheets non configuré');
  const { data } = await sheetsClient.spreadsheets.values.get({
    spreadsheetId: config.sheetId,
    range: `${tabName}!B${row}:G${row}`,
  });
  const values = data.values?.[0] || [];
  return {
    title: values[0] || '',
    date: values[1] || '',
    montant: values[2] || '',
    facture: values[3] || '',
    fournisseur: values[4] || '',
    client: values[5] || '',
  };
}

/** Corrige uniquement les colonnes B a G (champs modifiables). */
export async function updateFields(row, values, tabName = config.sheetTab) {
  if (!sheetsClient || !config.sheetId) throw new Error('Google Sheets non configuré');
  const rowNumber = Number(row);
  if (!Number.isInteger(rowNumber) || rowNumber < 2) throw new Error('Numéro de ligne invalide');

  await sheetsClient.spreadsheets.values.update({
    spreadsheetId: config.sheetId,
    range: `${tabName}!B${rowNumber}:G${rowNumber}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: {
      values: [[
        values.title || '',
        values.date || '',
        values.montant || '',
        values.facture || '',
        values.fournisseur || '',
        values.client || '',
      ]],
    },
  });
  return { row: rowNumber };
}

export function serviceAccountEmail() {
  return authClient?.email || config.serviceAccount?.client_email || null;
}
