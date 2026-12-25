import { config, fieldLabels, fieldsFor } from './config.js';

const EXTRACTION_PROMPT = `Tu es un extracteur de donnees documentaires. Analyse l'image fournie : c'est un document photographie ou scanne.

Reponds UNIQUEMENT avec un objet JSON valide, sans Markdown, avec exactement ces cles :
{
  "title": string|null,
  "date": string|null,
  "dateRaw": string|null,
  "montant": string|null,
  "facture": string|null,
  "fournisseur": string|null,
  "client": string|null,
  "banque": string|null,
  "beneficiaire": string|null,
  "mois": string|null,
  "intituleTiers": string|null,
  "confidence": "high"|"medium"|"low"
}

Regles :
- "title" : le titre ou l'objet principal du document (ex: "Facture n 2026-14", "Contrat de location"). Pas seulement le nom de l'entreprise sauf si c'est le seul intitule.
- "date" : la date la plus pertinente au format AAAA-MM-JJ. Priorise la date d'emission / date du document, pas l'echeance.
- "dateRaw" : la date exacte telle qu'ecrite sur le document.
- "montant" : TOUJOURS le prix total / montant total TTC (cherche "Total TTC", "Total", "Montant total", "Grand total", tel qu'ecrit avec sa devise). Ne prends JAMAIS "Net a payer", "Montant hors taxes", "RAS", une ligne individuelle ou un acompte. null si absent.
- "facture" : le numero de facture / reference du document (ex: "F-2026-014"). null si absent.
- "fournisseur" : le nom du fournisseur ou de l'emetteur du document (celui qui facture). null si absent.
- "client" : le nom du client / destinataire facture (ex: "Client: ACME", "A l'attention de ...", "Facture pour ..."). Ne pas confondre avec le fournisseur. null si absent.
- "banque" : le nom de la banque. Sur un document bancaire, il est souvent ecrit juste sous la date. null si absent.
- "beneficiaire" : le nom du beneficiaire du virement/paiement. null si absent.
- "mois" : le mois du releve, tel qu'ecrit (ex: "12/2026", "Decembre 2026"). null si absent.
- "intituleTiers" : l'intitule du tiers (le libelle de l'operation / nom du tiers) uniquement, sans detail supplementaire. null si absent.
- Si une information est absente ou illisible, mets null. Ne devine jamais.
- Reponds en JSON brut, rien d'autre.`;

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: { type: 'STRING', nullable: true },
    date: { type: 'STRING', nullable: true },
    dateRaw: { type: 'STRING', nullable: true },
    montant: { type: 'STRING', nullable: true },
    facture: { type: 'STRING', nullable: true },
    fournisseur: { type: 'STRING', nullable: true },
    client: { type: 'STRING', nullable: true },
    banque: { type: 'STRING', nullable: true },
    beneficiaire: { type: 'STRING', nullable: true },
    mois: { type: 'STRING', nullable: true },
    intituleTiers: { type: 'STRING', nullable: true },
    confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
  },
  required: ['title', 'date', 'dateRaw', 'montant', 'facture', 'fournisseur', 'client', 'banque', 'beneficiaire', 'mois', 'intituleTiers', 'confidence'],
};

function parseModelJson(text) {
  if (!text) return {};
  let cleaned = String(text).trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return {};
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return {};
  }
}

function pad(value) {
  return String(value).padStart(2, '0');
}

/** Ramene les formats courants de date vers AAAA-MM-JJ. */
export function normalizeDate(raw) {
  if (!raw) return null;
  const value = String(raw).trim();

  let match = value.match(/\b(\d{4})[\/.-](\d{1,2})[\/.-](\d{1,2})\b/);
  if (match) return `${match[1]}-${pad(match[2])}-${pad(match[3])}`;

  match = value.match(/\b(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})\b/);
  if (match) {
    let [day, month, year] = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (year < 100) year += year < 70 ? 2000 : 1900;
    if (month > 12 && day <= 12) [day, month] = [month, day];
    if (day <= 31 && month <= 12) return `${year}-${pad(month)}-${pad(day)}`;
  }

  const months = {
    janvier: 1, january: 1, fevrier: 2, february: 2, mars: 3, march: 3,
    avril: 4, april: 4, mai: 5, may: 5, juin: 6, june: 6,
    juillet: 7, july: 7, aout: 8, august: 8, septembre: 9, september: 9,
    octobre: 10, october: 10, novembre: 11, november: 11, decembre: 12, december: 12,
  };
  match = value.match(/\b(\d{1,2})\s+([a-zéûêàâîôûùç]+)\s+(\d{4})\b/i);
  if (match) {
    const month = months[match[2].toLowerCase()];
    if (month) return `${match[3]}-${pad(month)}-${pad(match[1])}`;
  }

  return null;
}

export async function callGemini(base64, mimeType, { apiKey, model, prompt, schema } = {}) {
  const key = apiKey || config.geminiApiKey;
  const name = model || config.geminiModel;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(name)}:generateContent?key=${encodeURIComponent(key)}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(90_000),
    body: JSON.stringify({
      contents: [{
        parts: [
          { text: prompt || EXTRACTION_PROMPT },
          { inlineData: { mimeType, data: base64 } },
        ],
      }],
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
        responseSchema: schema || RESPONSE_SCHEMA,
      },
    }),
  });

  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`Gemini ${response.status}: ${raw.slice(0, 400)}`);
  }
  const data = JSON.parse(raw);
  return data?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('') || '';
}

async function callOpenAI(base64, mimeType, prompt) {
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.openaiApiKey}`,
    },
    signal: AbortSignal.timeout(90_000),
    body: JSON.stringify({
      model: config.openaiModel,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: prompt || EXTRACTION_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Extrais les donnees de ce document.' },
            { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64}`, detail: 'high' } },
          ],
        },
      ],
    }),
  });

  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`OpenAI ${response.status}: ${raw.slice(0, 400)}`);
  }
  const data = JSON.parse(raw);
  return data?.choices?.[0]?.message?.content || '';
}

function textOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

const FIELD_RULES = {
  title: `- "title" : le titre ou l'objet principal du document (ex: "Facture n 2026-14", "Bon de commande"). Pas seulement le nom de l'entreprise sauf si c'est le seul intitule.`,
  date: `- "date" : la date la plus pertinente au format AAAA-MM-JJ. Priorise la date d'emission / date du document, pas l'echeance.`,
  dateRaw: `- "dateRaw" : la date exacte telle qu'ecrite sur le document.`,
  montant: `- "montant" : TOUJOURS le prix total / montant total TTC (cherche "Total TTC", "Total", "Montant total", "Grand total", tel qu'ecrit avec sa devise). Ne prends JAMAIS "Net a payer", "Montant hors taxes", "RAS", une ligne individuelle ou un acompte. null si absent.`,
  facture: `- "facture" : le numero de facture / reference du document (ex: "F-2026-014"). null si absent.`,
  fournisseur: `- "fournisseur" : le nom du fournisseur ou de l'emetteur du document (celui qui facture). null si absent.`,
  client: `- "client" : le nom du client / destinataire facture. Ne pas confondre avec le fournisseur. null si absent.`,
  banque: `- "banque" : le nom de la banque. null si absent.`,
  beneficiaire: `- "beneficiaire" : le nom du beneficiaire du virement/paiement. null si absent.`,
  mois: `- "mois" : le mois du document, tel qu'ecrit (ex: "12/2026", "Decembre 2026"). null si absent.`,
  intituleTiers: `- "intituleTiers" : l'intitule du tiers (libelle de l'operation / nom du tiers) uniquement, sans detail supplementaire. null si absent.`,
};

/** Construit le prompt et le schema selon les champs de la categorie choisie. */
export function buildExtraction(tab) {
  const fields = fieldsFor(tab);
  const labels = fieldLabels(tab);
  const keys = ['title', 'date', 'dateRaw', ...fields].filter((key, index, list) => list.indexOf(key) === index);
  const rules = keys.map((key) => FIELD_RULES[key]
    || `- "${key}" : ${labels[key] || key} tel qu'ecrit sur le document. null si absent.`);
  const context = tab === 'Banque'
    ? 'Contexte BANQUE : extrais surtout la date, le nom de la banque (souvent juste sous la date), le beneficiaire et le montant.'
    : tab === 'Relevé bancaire'
      ? "Contexte RELEVE BANCAIRE : extrais uniquement le mois du releve, le nom de la banque et l'intitule du tiers (sans autre detail)."
      : tab && tab !== 'Factures'
        ? `Contexte : document de type "${tab}". Concentre-toi sur les champs demandes : ${fields.map((key) => labels[key] || key).join(', ')}.`
        : 'Contexte FACTURE : le montant est TOUJOURS le TOTAL TTC ou le prix total, jamais le net a payer ni le montant hors taxes.';

  const prompt = `Tu es un extracteur de donnees documentaires. Analyse l'image fournie : c'est un document photographie ou scanne.\n\nReponds UNIQUEMENT avec un objet JSON valide, sans Markdown, avec exactement ces cles :\n{\n${keys.map((key) => `  "${key}": string|null`).join(',\n')},\n  "confidence": "high"|"medium"|"low"\n}\n\nRegles :\n${rules.join('\n')}\n- Si une information est absente ou illisible, mets null. Ne devine jamais.\n- Reponds en JSON brut, rien d'autre.\n\n${context}`;
  const properties = Object.fromEntries(keys.map((key) => [key, { type: 'STRING', nullable: true }]));
  properties.confidence = { type: 'STRING', enum: ['high', 'medium', 'low'] };
  const schema = { type: 'OBJECT', properties, required: [...keys, 'confidence'] };
  return { fields, keys, prompt, schema };
}

/**
 * Extrait les champs depuis une image. En cas d'echec du LLM, renvoie un
 * resultat de secours pour ne pas bloquer l'envoi du document.
 */
export async function extractFields(imageBuffer, mimeType = 'image/jpeg', tab) {
  const { fields, keys, prompt, schema } = buildExtraction(tab);
  const empty = Object.fromEntries(keys.map((key) => [key, null]));
  try {
    const base64 = imageBuffer.toString('base64');
    const text = config.llmProvider === 'openai'
      ? await callOpenAI(base64, mimeType, prompt)
      : await callGemini(base64, mimeType, { prompt, schema });

    const parsed = parseModelJson(text);
    const dateRaw = textOrNull(parsed.dateRaw) || textOrNull(parsed.date);
    const result = { ...empty, dateRaw };
    result.date = normalizeDate(parsed.date) || normalizeDate(dateRaw);
    for (const key of fields) {
      if (key === 'date') continue;
      result[key] = textOrNull(parsed[key]);
    }
    const complete = tab === 'Banque'
      ? Boolean(result.date && result.banque && result.beneficiaire && result.montant)
      : tab === 'Relevé bancaire'
        ? Boolean(result.mois && result.banque && result.intituleTiers)
        : tab === 'Factures'
          ? Boolean(result.title && result.date)
          : fields.some((key) => Boolean(result[key]));
    const confidence = ['high', 'medium', 'low'].includes(parsed.confidence)
      ? parsed.confidence
      : (complete ? 'high' : 'low');

    return { ...result, confidence, needsReview: !complete, error: null };
  } catch (error) {
    return { ...empty, confidence: 'low', needsReview: true, error: error.message };
  }
}

/** Verifie une cle Gemini avec un appel minuscule. */
export async function validateGeminiKey(apiKey, model) {
  const key = String(apiKey || '').trim();
  if (!key) return { valid: false, message: 'Clé vide' };
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model || config.geminiModel)}:generateContent?key=${encodeURIComponent(key)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'Reponds uniquement: OK' }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 8 },
      }),
    });
    const raw = await response.text();
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(raw);
        message = parsed?.error?.message || message;
      } catch { /* on garde le statut */ }
      return { valid: false, message: message.slice(0, 300) };
    }
    return { valid: true, message: 'Clé valide' };
  } catch (error) {
    return { valid: false, message: error.message };
  }
}
