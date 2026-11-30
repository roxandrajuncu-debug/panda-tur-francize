// /api/mcp — serverul MCP al CRM-ului Panda Tur (transport „Streamable HTTP”, fără stare, răspunsuri JSON).
// Se conectează din Claude Code:  claude mcp add --transport http panda-crm https://<site>/api/mcp --header "Authorization: Bearer <MCP_TOKEN>"
// Fără antetul Authorization: Bearer <MCP_TOKEN> corect (tokenul stă doar în variabilele Vercel) răspunde 401.
import crypto from 'node:crypto';
import { send, readBody } from '../lib/http.js';
import { STAGES, STATUS_OF_STAGE, withHistory } from '../lib/lead.js';
import { listLeads, saveLead } from '../lib/store.js';
import { ensureInvoice, invoiceLabel } from '../lib/invoices.js';

const TOKEN = () => (process.env.MCP_TOKEN || '').trim();
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const TZ = 'Europe/Chisinau';

function tokenOk(req) {
  const want = TOKEN();
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || '').trim());
  if (want.length < 16 || !m) return false;
  const a = crypto.createHash('sha256').update(m[1].trim()).digest();
  const b = crypto.createHash('sha256').update(want).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------- ajutoare ----------
const STAGE_NAME = { nou: 'Nou', apel: 'Apel', intalnire: 'Întâlnire', contract: 'Contract', achitat: 'Achitat', respins: 'Respins' };
const SOURCE_NAME = { site: 'Site', manual: 'Manual', telegram: 'Telegram', vizitka: 'Carte de vizită', facebook: 'Facebook', instagram: 'Instagram', telefon: 'Telefon', email: 'Email', altul: 'Altă sursă', voce: 'Голос (agent vocal)' };
const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ё/g, 'е').trim();
const digits = (s) => String(s ?? '').replace(/\D/g, '');
const dayOf = (iso) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: TZ }); // YYYY-MM-DD în ora Moldovei
const fmt = (iso) => new Date(iso).toLocaleString('ro-RO', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

// Etapa din cuvintele utilizatorului (română, rusă, engleză).
const STAGE_WORDS = {
  nou: ['nou', 'noua', 'new', 'новый', 'новая', 'новые', 'новое'],
  apel: ['apel', 'call', 'sunat', 'звонок', 'звонка', 'созвон'],
  intalnire: ['intalnire', 'meeting', 'встреча', 'встречу'],
  contract: ['contract', 'контракт', 'договор'],
  achitat: ['achitat', 'achitata', 'platit', 'paid', 'оплачено', 'оплачен', 'оплата', 'оплачена'],
  respins: ['respins', 'respinsa', 'rejected', 'refuz', 'отказ', 'отклонено', 'отклонен'],
};
function stageFrom(text) {
  const t = norm(text).replace(/[«»"'“”„]/g, '');
  for (const [st, words] of Object.entries(STAGE_WORDS)) if (words.includes(t)) return st;
  return null;
}

const brief = (l) => ({
  id: l.id, nume: l.name, telefon: l.phone, email: l.email || undefined, oras: l.city || undefined,
  etapa: STAGE_NAME[l.stage] || l.stage, sursa: SOURCE_NAME[l.source] || l.source, creata: fmt(l.createdAt),
});

function periodRange({ perioada, de_la, pana_la }) {
  const today = dayOf(new Date().toISOString());
  const shift = (n) => { const d = new Date(today + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (de_la || pana_la) {
    if ((de_la && !re.test(de_la)) || (pana_la && !re.test(pana_la))) throw new Error('Datele se scriu ca AAAA-LL-ZZ, de exemplu 2026-11-30.');
    return { from: de_la || '0000-01-01', to: pana_la || today, label: `${de_la || 'început'} – ${pana_la || today}` };
  }
  switch (perioada || 'azi') {
    case 'azi': return { from: today, to: today, label: `azi (${today})` };
    case 'ieri': return { from: shift(1), to: shift(1), label: `ieri (${shift(1)})` };
    case '7zile': return { from: shift(6), to: today, label: `ultimele 7 zile (${shift(6)} – ${today})` };
    case '30zile': return { from: shift(29), to: today, label: `ultimele 30 de zile (${shift(29)} – ${today})` };
    case 'toate': return { from: '0000-01-01', to: '9999-12-31', label: 'toată perioada' };
    default: throw new Error('perioada poate fi: azi, ieri, 7zile, 30zile, toate.');
  }
}

// ---------- instrumentele ----------
const TOOLS = [
  {
    name: 'lista_cereri',
    title: 'Cererile pe o perioadă',
    description: 'Lista și numărul cererilor de franciză create într-o perioadă (ora Moldovei). Folosește-l pentru întrebări ca „câte cereri sunt azi?”, „cereri din ultima săptămână”.',
    inputSchema: {
      type: 'object',
      properties: {
        perioada: { type: 'string', enum: ['azi', 'ieri', '7zile', '30zile', 'toate'], description: 'Perioada predefinită. Implicit: azi.' },
        de_la: { type: 'string', description: 'Opțional: data de început, AAAA-LL-ZZ (inclusiv).' },
        pana_la: { type: 'string', description: 'Opțional: data de sfârșit, AAAA-LL-ZZ (inclusiv).' },
        etapa: { type: 'string', enum: STAGES, description: 'Opțional: doar cererile din această etapă.' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'cauta_client',
    title: 'Caută un client',
    description: 'Caută clienți după nume, telefon, email sau oraș. Întoarce id-ul, datele, etapa și istoria etapelor.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Numele (sau o parte), telefonul, emailul sau orașul.' } },
      required: ['text'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'schimba_etapa',
    title: 'Schimbă etapa în pâlnie',
    description: 'Mută un client în altă etapă a pâlniei: nou, apel, intalnire, contract, achitat („Оплачено”), respins. Trecerea se scrie în istoria fișei cu marcajul „MCP”. Dacă numele se potrivește la mai mulți clienți, cere id-ul.',
    inputSchema: {
      type: 'object',
      properties: {
        client: { type: 'string', description: 'Id-ul clientului sau numele lui.' },
        etapa: { type: 'string', description: 'Etapa nouă: nou, apel, intalnire, contract, achitat, respins (merg și în rusă: «Оплачено», «Отказ»…).' },
      },
      required: ['client', 'etapa'],
    },
    annotations: { destructiveHint: false, idempotentHint: true },
  },
];

async function callTool(name, args = {}) {
  if (name === 'lista_cereri') {
    if (args.etapa && !STAGES.includes(args.etapa)) throw new Error('etapa poate fi: ' + STAGES.join(', '));
    const { from, to, label } = periodRange(args);
    const rows = (await listLeads()).filter((l) => { const d = dayOf(l.createdAt); return d >= from && d <= to && (!args.etapa || l.stage === args.etapa); });
    const perStage = Object.fromEntries(STAGES.map((s) => [STAGE_NAME[s], rows.filter((l) => l.stage === s).length]).filter(([, n]) => n));
    return { perioada: label, total: rows.length, pe_etape: perStage, cereri: rows.slice(0, 50).map(brief), ...(rows.length > 50 ? { nota: 'Arăt primele 50.' } : {}) };
  }

  if (name === 'cauta_client') {
    const q = norm(args.text);
    const qd = digits(args.text);
    if (q.length < 2) throw new Error('Scrie cel puțin 2 caractere.');
    const rows = (await listLeads()).filter((l) =>
      norm(l.name).includes(q) || norm(l.email).includes(q) || norm(l.city).includes(q) || (qd.length >= 4 && digits(l.phone).includes(qd)) || l.id === args.text.trim());
    return {
      gasite: rows.length,
      clienti: rows.slice(0, 20).map((l) => ({
        ...brief(l),
        istoria: (l.history?.length ? l.history : [{ stage: l.stage, at: l.createdAt }]).map((h) => `${STAGE_NAME[h.stage] || h.stage} — ${fmt(h.at)}${h.by ? ' (' + h.by + ')' : ''}`),
      })),
    };
  }

  if (name === 'schimba_etapa') {
    const stage = STAGES.includes(args.etapa) ? args.etapa : stageFrom(args.etapa);
    if (!stage) throw new Error('Etapă necunoscută. Folosește: ' + STAGES.join(', ') + '.');
    const all = await listLeads();
    const key = String(args.client || '').trim();
    let matches = all.filter((l) => l.id === key);
    if (!matches.length) { const q = norm(key); matches = q.length >= 2 ? all.filter((l) => norm(l.name).includes(q)) : []; }
    if (!matches.length) throw new Error(`Nu am găsit clientul „${key}”. Caută-l mai întâi cu cauta_client.`);
    if (matches.length > 1) {
      return { ambiguu: true, mesaj: 'Mai mulți clienți se potrivesc. Repetă cu id-ul.', clienti: matches.slice(0, 10).map(brief) };
    }
    const old = matches[0];
    if (old.stage === stage) return { schimbat: false, mesaj: `${old.name} e deja în etapa „${STAGE_NAME[stage]}”.`, client: brief(old) };
    const now = new Date().toISOString();
    const base = old.history?.length ? old : { history: [{ stage: old.stage, at: old.createdAt }] };
    const saved = await saveLead({ ...old, stage, status: STATUS_OF_STAGE[stage], updatedAt: now, history: withHistory(base, stage, now, 'MCP') });
    let factura;
    if (stage === 'contract') { try { const r = await ensureInvoice(saved, { auto: true }); factura = `${invoiceLabel(r.invoice.number)}${r.created ? ' (emisă acum)' : ' (exista deja)'}`; } catch (err) { factura = 'nu s-a emis: ' + err.message; } }
    return { schimbat: true, mesaj: `${saved.name}: ${STAGE_NAME[old.stage]} → ${STAGE_NAME[stage]} (scris în istorie cu marcajul MCP).`, client: brief(saved), ...(factura ? { factura } : {}) };
  }

  const e = new Error('Instrument necunoscut: ' + name); e.rpc = -32602; throw e;
}

// ---------- JSON-RPC ----------
async function handleRpc(msg) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') return fail(-32600, 'Cerere JSON-RPC invalidă');
  if (method.startsWith('notifications/')) return null;

  switch (method) {
    case 'initialize': {
      const asked = params?.protocolVersion;
      return ok({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'panda-tur-crm', title: 'CRM francize Panda Tur', version: '1.0.0' },
        instructions: 'CRM-ul francizei Panda Tur (Moldova). Etape: nou, apel, intalnire, contract, achitat, respins. Datele sunt în ora Moldovei.',
      });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call': {
      try {
        const data = await callTool(params?.name, params?.arguments || {});
        return ok({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data });
      } catch (err) {
        if (err.rpc) return fail(err.rpc, err.message);
        return ok({ content: [{ type: 'text', text: 'Eroare: ' + err.message }], isError: true });
      }
    }
    default:
      return isNotification ? null : fail(-32601, 'Metodă necunoscută: ' + method);
  }
}

export default async function handler(req, res) {
  // Fără token valid: eroare de acces, indiferent de metodă.
  if (!tokenOk(req)) return send(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Acces interzis: lipsește sau e greșit tokenul (Authorization: Bearer …).' } });

  if (req.method === 'GET' || req.method === 'DELETE') return send(res, 405, { error: 'Serverul nu deschide flux SSE; folosește POST.' }, { Allow: 'POST' });
  if (req.method !== 'POST') return send(res, 405, { error: 'Metodă nepermisă' }, { Allow: 'POST' });

  try {
    const body = await readBody(req, 200_000);
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(handleRpc))).filter(Boolean);
      if (!out.length) { res.statusCode = 202; return res.end(); }
      return send(res, 200, out);
    }
    const out = await handleRpc(body);
    if (!out) { res.statusCode = 202; return res.end(); }
    send(res, 200, out);
  } catch (err) {
    console.error(err);
    send(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Eroare internă' } });
  }
}
