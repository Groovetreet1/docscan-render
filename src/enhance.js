import { config } from './config.js';

const PROMPT = `Nettoie et recadre cette photo de document pour l'impression.
- Détecte les bords du document, supprime tout le fond de bureau et recadre exactement sur le document.
- Corrige la perspective pour que la page soit bien droite et de face.
- Corrige la lumière, retire les ombres, augmente le contraste et la netteté du texte.
- Conserve EXACTEMENT tout le texte et toutes les données : ne réécris, n'invente, ne supprime et ne modifie aucun mot, chiffre, tampon ou signature.
- Fond blanc propre, document entier visible, aucun élément coupé.
- Ne change pas le contenu, uniquement la géométrie et la qualité d'image.`;

/**
 * Recadre et nettoie une photo via Gemini Nano Banana (image editing).
 * Renvoie un Buffer JPEG, ou null si le modèle n'est pas disponible.
 */
export async function enhancePhotoWithGemini(buffer, mimeType = 'image/jpeg') {
  const key = config.geminiApiKey;
  if (!key) return null;

  const model = process.env.IMAGE_ENHANCE_MODEL || 'gemini-nano-banana-3';
  const body = {
    model,
    input: [
      { type: 'image', mime_type: mimeType, data: buffer.toString('base64') },
      { type: 'text', text: PROMPT },
    ],
    response_format: {
      type: 'image',
      mime_type: 'image/jpeg',
      image_size: '2K',
    },
  };

  try {
    const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: {
        'x-goog-api-key': key,
        'Content-Type': 'application/json',
        'Api-Revision': '2026-05-20',
      },
      signal: AbortSignal.timeout(300_000),
      body: JSON.stringify(body),
    });
    const raw = await response.text();
    if (!response.ok) {
      console.warn('[enhance] Gemini image:', raw.slice(0, 300));
      return null;
    }
    const data = JSON.parse(raw);
    const image = data.output_image
      || (data.steps || []).flatMap((step) => step.content || []).find((part) => part.type === 'image');
    if (!image?.data) return null;
    return Buffer.from(image.data, 'base64');
  } catch (error) {
    console.warn('[enhance] échec:', error.message);
    return null;
  }
}
