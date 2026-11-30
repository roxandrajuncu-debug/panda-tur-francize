// /api/voice-lead — cererea lăsată prin agentul vocal ElevenLabs de pe /aplica.
// Apelul vine de la serverul ElevenLabs (instrument „webhook”), nu din browser.
// Fără antetul X-Voice-Secret corect (= VOICE_WEBHOOK_SECRET din Vercel) răspunde 401.
import crypto from 'node:crypto';
import { send, readBody, newId, handleError } from '../lib/http.js';
import { cleanLead, withHistory, PACKAGES } from '../lib/lead.js';
import { saveLead } from '../lib/store.js';
import { notifyNewLead } from '../lib/telegram.js';

// VOICE_WEBHOOK_SECRET_2 = secretul curent (rotit); VOICE_WEBHOOK_SECRET rămâne doar ca rezervă.
const SECRET = () => (process.env.VOICE_WEBHOOK_SECRET_2 || process.env.VOICE_WEBHOOK_SECRET || '').trim();

function secretOk(req) {
  const want = SECRET();
  // trim: un spațiu sau un rând nou copiat din greșeală la capăt nu blochează cererile
  const got = String(req.headers['x-voice-secret'] || '').trim();
  if (want.length < 16 || !got) return false;
  const a = crypto.createHash('sha256').update(got).digest();
  const b = crypto.createHash('sha256').update(want).digest();
  return crypto.timingSafeEqual(a, b);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Metodă nepermisă' }, { Allow: 'POST' });
  if (!secretOk(req)) {
    // Doar lungimile, niciodată valorile: ajută să vezi dacă antetul lipsește sau e alt secret.
    console.warn(`voice-lead 401: antet ${String(req.headers['x-voice-secret'] || '').trim().length} caractere, Vercel ${SECRET().length} caractere`);
    return send(res, 401, { error: 'Acces interzis' });
  }
  try {
    const body = await readBody(req, 10_000);
    const pkg = String(body.package || '').toLowerCase();
    const { lead, missing } = cleanLead({
      name: body.name,
      phone: body.phone,
      email: body.email,
      city: body.city,
      package: PACKAGES.includes(pkg) ? pkg : '',
      comment: body.comment,
      source: 'voce',
      stage: 'nou',
      notes: 'Cerere lăsată prin agentul vocal de pe site' + (body.conversation_id ? ` (conversația ${String(body.conversation_id).slice(0, 80)})` : '') + '.',
    });
    // Agentul primește textul erorii și îi cere clientului ce lipsește.
    if (missing.length) return send(res, 400, { ok: false, error: 'Lipsește: ' + missing.join(', ') + '. Întreabă clientul din nou.' });

    const now = new Date().toISOString();
    const saved = await saveLead({ ...lead, id: newId(), createdAt: now, updatedAt: now, history: withHistory(null, 'nou', now) });

    const host = req.headers['x-forwarded-host'] || req.headers.host;
    await notifyNewLead(saved, host ? `https://${host}/` : '');

    send(res, 201, { ok: true, message: 'Cererea a fost înregistrată. Un manager îl sună pe client în zilele lucrătoare.' });
  } catch (err) {
    handleError(res, err);
  }
}
