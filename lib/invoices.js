// Facturi: crearea (fără dubluri), PDF-ul, trimiterea în Telegram și marcarea ca achitată.
// Numărul vine din secvența Postgres (vezi supabase/migrare-dz4-facturi.sql), deci nu se repetă.
import { newId } from './http.js';
import { STATUS_OF_STAGE, withHistory } from './lead.js';
import { PACKAGE_TITLE } from './packages.js';
import { getLead, saveLead, activeInvoiceForLead, insertInvoice, patchInvoice } from './store.js';

const TZ = 'Europe/Chisinau';
const DUE_DAYS = 10;
export const PRICES = { start: 10000, standard: 18000, premium: 30000 };

// Rechizitele furnizorului. DATE DE EXEMPLU: se înlocuiesc cu cele reale ale companiei înainte de lansare.
export const SELLER = {
  name: 'Panda Tur SRL',
  idno: '1000000000000',
  address: 'mun. Chișinău, str. Exemplu 1, MD-2001',
  iban: 'MD00EX000000000000000000',
  bank: 'BC „Exemplu Bank” SA',
  bic: 'EXMPMD2X',
  phone: '+373 XX XXX XXX',
  email: 'franciza@exemplu.md',
};

export const invoiceLabel = (n) => 'PT-' + String(n).padStart(4, '0');
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: TZ }); // AAAA-LL-ZZ
const addDays = (ymd, n) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export const fmtDate = (ymd) => (ymd ? ymd.slice(8, 10) + '.' + ymd.slice(5, 7) + '.' + ymd.slice(0, 4) : '');
export function money(n) {
  const [i, d] = Number(n || 0).toFixed(2).split('.');
  return i.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + d;
}

// Factura pentru client: dacă are deja una activă, o întoarce pe aceea (nu face dublură).
export async function ensureInvoice(lead, { auto = false } = {}) {
  const existing = await activeInvoiceForLead(lead.id);
  if (existing) return { invoice: existing, created: false };
  const pkg = PRICES[lead.package] ? lead.package : 'start';
  const items = [
    { name: `Taxă de intrare în franciza Panda Tour — pachet ${PACKAGE_TITLE[pkg]}`, qty: 1, price: PRICES[pkg] },
  ];
  const issue = today();
  const row = {
    id: newId(),
    lead_id: lead.id,
    issue_date: issue,
    due_date: addDays(issue, DUE_DAYS),
    client: { name: lead.name, company: lead.company || '', phone: lead.phone, email: lead.email || '', city: lead.city || '' },
    items,
    total: items.reduce((s, it) => s + it.qty * it.price, 0),
    currency: 'EUR',
    auto,
  };
  try {
    return { invoice: await insertInvoice(row), created: true };
  } catch (err) {
    // Două cereri în același timp: indexul unic oprește a doua, o întoarcem pe cea existentă.
    if (/duplicate key|unique/i.test(err.message)) {
      const again = await activeInvoiceForLead(lead.id);
      if (again) return { invoice: again, created: false };
    }
    throw err;
  }
}

// Plata: factura devine „achitată”, iar clientul trece în „Achitat” (o singură dată).
export async function markPaid(invoice) {
  const now = new Date().toISOString();
  const inv = invoice.status === 'achitata' ? invoice : await patchInvoice(invoice.id, { status: 'achitata', paid_at: now });
  const lead = await getLead(invoice.leadId);
  let savedLead = lead;
  if (lead && lead.stage !== 'achitat') {
    const base = lead.history?.length ? lead : { history: [{ stage: lead.stage, at: lead.createdAt }] };
    savedLead = await saveLead({ ...lead, stage: 'achitat', status: STATUS_OF_STAGE.achitat, updatedAt: now, history: withHistory(base, 'achitat', now, 'Factură') });
  }
  return { invoice: inv, lead: savedLead };
}

// ---------- PDF ----------
const FONT_URLS = {
  regular: [
    'https://raw.githubusercontent.com/notofonts/notofonts.github.io/main/fonts/NotoSans/hinted/ttf/NotoSans-Regular.ttf',
    'https://cdn.jsdelivr.net/gh/notofonts/notofonts.github.io@main/fonts/NotoSans/hinted/ttf/NotoSans-Regular.ttf',
  ],
  bold: [
    'https://raw.githubusercontent.com/notofonts/notofonts.github.io/main/fonts/NotoSans/hinted/ttf/NotoSans-Bold.ttf',
    'https://cdn.jsdelivr.net/gh/notofonts/notofonts.github.io@main/fonts/NotoSans/hinted/ttf/NotoSans-Bold.ttf',
  ],
};
const fontCache = {};
async function fontBytes(kind) {
  if (fontCache[kind]) return fontCache[kind];
  for (const url of FONT_URLS[kind]) {
    try {
      const r = await fetch(url);
      if (r.ok) return (fontCache[kind] = new Uint8Array(await r.arrayBuffer()));
    } catch {}
  }
  throw new Error('Fontul pentru PDF nu s-a putut descărca.');
}

// pdf-lib se încarcă doar când chiar facem un PDF: salvarea clienților nu depinde de el.
async function pdfLibs() {
  const m = await import('pdf-lib');
  const lib = m.PDFDocument ? m : m.default;
  const fk = await import('@pdf-lib/fontkit');
  return { PDFDocument: lib.PDFDocument, rgb: lib.rgb, fontkit: fk.default || fk };
}

export async function invoicePdf(inv) {
  const { PDFDocument, rgb, fontkit } = await pdfLibs();
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const [reg, bold] = await Promise.all([doc.embedFont(await fontBytes('regular'), { subset: true }), doc.embedFont(await fontBytes('bold'), { subset: true })]);
  const label = invoiceLabel(inv.number);
  doc.setTitle(`Factura ${label}`);
  doc.setAuthor(SELLER.name);
  const page = doc.addPage([595.28, 841.89]); // A4
  const W = 595.28, M = 48;
  const ink = rgb(0.12, 0.14, 0.16), muted = rgb(0.42, 0.45, 0.48), line = rgb(0.85, 0.87, 0.89), brand = rgb(0.18, 0.62, 0.25);
  let y = 841.89 - M;
  const text = (t, x, yy, { size = 10, font = reg, color = ink } = {}) => page.drawText(String(t ?? ''), { x, y: yy, size, font, color });
  const right = (t, xr, yy, o = {}) => { const s = o.size || 10, f = o.font || reg; text(t, xr - f.widthOfTextAtSize(String(t), s), yy, o); };
  const wrap = (t, maxW, size = 10, font = reg) => {
    const words = String(t).split(/\s+/); const out = []; let cur = '';
    for (const w of words) { const nx = cur ? cur + ' ' + w : w; if (font.widthOfTextAtSize(nx, size) > maxW && cur) { out.push(cur); cur = w; } else cur = nx; }
    if (cur) out.push(cur); return out;
  };

  // Antet
  text('Panda Tour', M, y - 6, { size: 20, font: bold, color: brand });
  text('Departamentul francize', M, y - 22, { size: 9, color: muted });
  right('FACTURĂ', W - M, y - 6, { size: 22, font: bold });
  right(`Nr. ${label}`, W - M, y - 24, { size: 11, font: bold });
  y -= 52;
  right(`Data emiterii: ${fmtDate(inv.issueDate)}`, W - M, y, { size: 10 });
  right(`Termen de plată: ${fmtDate(inv.dueDate)}`, W - M, y - 14, { size: 10, font: bold });
  if (inv.status === 'achitata') right(`ACHITATĂ${inv.paidAt ? ' · ' + new Date(inv.paidAt).toLocaleDateString('ro-RO', { timeZone: TZ }) : ''}`, W - M, y - 30, { size: 11, font: bold, color: brand });
  y -= 50;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1, color: line });
  y -= 22;

  // Furnizor | Client
  const colW = (W - 2 * M - 24) / 2, xc = M + colW + 24;
  text('FURNIZOR', M, y, { size: 8, font: bold, color: muted });
  text('(date de exemplu)', M + 58, y, { size: 8, color: muted });
  text('CLIENT', xc, y, { size: 8, font: bold, color: muted });
  y -= 16;
  const seller = [[SELLER.name, bold], [`IDNO: ${SELLER.idno}`], [SELLER.address], [`IBAN: ${SELLER.iban}`], [`${SELLER.bank}, BIC ${SELLER.bic}`], [`${SELLER.phone} · ${SELLER.email}`]];
  const c = inv.client || {};
  const client = [[c.company || c.name, bold], ...(c.company ? [[`Reprezentant: ${c.name}`]] : []), ...(c.city ? [[`Localitatea: ${c.city}`]] : []), [`Telefon: ${c.phone || '—'}`], ...(c.email ? [[`Email: ${c.email}`]] : [])];
  let ys = y, yc = y;
  for (const [t, f] of seller) for (const l of wrap(t, colW, 10, f || reg)) { text(l, M, ys, { font: f || reg }); ys -= 14; }
  for (const [t, f] of client) for (const l of wrap(t, colW, 10, f || reg)) { text(l, xc, yc, { font: f || reg }); yc -= 14; }
  y = Math.min(ys, yc) - 18;

  // Tabelul pozițiilor
  // Marginile din dreapta ale coloanelor numerice (textul se aliniază la dreapta).
  const cols = { nr: M, desc: M + 28, qtyR: W - M - 215, priceR: W - M - 105, sumR: W - M - 6 };
  page.drawRectangle({ x: M, y: y - 6, width: W - 2 * M, height: 22, color: rgb(0.95, 0.96, 0.97) });
  text('Nr.', cols.nr + 4, y, { size: 9, font: bold, color: muted });
  text('Denumire', cols.desc, y, { size: 9, font: bold, color: muted });
  right('Cant.', cols.qtyR, y, { size: 9, font: bold, color: muted });
  right(`Preț, ${inv.currency}`, cols.priceR, y, { size: 9, font: bold, color: muted });
  right(`Sumă, ${inv.currency}`, cols.sumR, y, { size: 9, font: bold, color: muted });
  y -= 26;
  (inv.items || []).forEach((it, i) => {
    const lines = wrap(it.name, cols.qtyR - 40 - cols.desc);
    text(String(i + 1), cols.nr + 4, y);
    lines.forEach((l, k) => text(l, cols.desc, y - k * 13));
    right(String(it.qty), cols.qtyR, y);
    right(money(it.price), cols.priceR, y);
    right(money(it.qty * it.price), cols.sumR, y);
    y -= Math.max(1, lines.length) * 13 + 10;
    page.drawLine({ start: { x: M, y: y + 4 }, end: { x: W - M, y: y + 4 }, thickness: 0.5, color: line });
  });
  y -= 10;
  const totalTxt = `${money(inv.total)} ${inv.currency}`;
  right(totalTxt, cols.sumR, y, { size: 13, font: bold, color: brand });
  right('TOTAL DE PLATĂ', cols.sumR - bold.widthOfTextAtSize(totalTxt, 13) - 18, y + 1, { size: 11, font: bold });
  y -= 16;
  right('Scutit de TVA (franciză, date de exemplu)', cols.sumR, y, { size: 8, color: muted });

  // Note de plată
  y -= 40;
  text('Condiții de plată', M, y, { size: 10, font: bold });
  y -= 15;
  for (const l of wrap(`Achitați prin transfer bancar pe IBAN ${SELLER.iban} până la ${fmtDate(inv.dueDate)}. În destinația plății indicați „Factura ${label}”.`, W - 2 * M)) { text(l, M, y, { color: muted }); y -= 13; }
  text('Document generat automat de CRM-ul francizei Panda Tour.', M, M - 10, { size: 8, color: muted });

  return doc.save();
}

// ---------- Telegram ----------
// Clientul primește PDF-ul în Telegram dacă și-a legat contul (Mini App); altfel pleacă în chatul echipei.
export async function sendInvoiceTelegram(inv, pdfBytes) {
  const token = process.env.TELEGRAM_BOT_TOKEN || '';
  const team = process.env.TELEGRAM_CHAT_ID || '';
  if (!token) throw new Error('Telegram nu e configurat (TELEGRAM_BOT_TOKEN).');
  const lead = await getLead(inv.leadId);
  const toClient = Boolean(lead?.tgUserId);
  const chat = toClient ? String(lead.tgUserId) : team;
  if (!chat) throw new Error('Nu există destinatar: clientul nu are Telegram legat, iar TELEGRAM_CHAT_ID lipsește.');
  const label = invoiceLabel(inv.number);
  const esc = (s) => String(s ?? '').replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]);
  const caption =
    `🧾 <b>Factura ${label}</b>\n` +
    `Client: ${esc(inv.client?.name)}${inv.client?.city ? ' (' + esc(inv.client.city) + ')' : ''}\n` +
    `Suma: <b>${money(inv.total)} ${inv.currency}</b>\n` +
    `Termen de plată: ${fmtDate(inv.dueDate)}` +
    (toClient ? '' : `\n\n<i>Clientul nu are Telegram legat — factura e trimisă echipei pentru redirecționare${inv.client?.email ? ' pe ' + esc(inv.client.email) : ''}.</i>`);
  const form = new FormData();
  form.append('chat_id', chat);
  form.append('caption', caption);
  form.append('parse_mode', 'HTML');
  form.append('document', new Blob([pdfBytes], { type: 'application/pdf' }), `Factura-${label}.pdf`);
  const r = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: 'POST', body: form });
  const d = await r.json().catch(() => ({}));
  if (!d.ok) throw new Error('Telegram: ' + (d.description || r.status));
  const saved = await patchInvoice(inv.id, { sent_at: new Date().toISOString(), sent_via: toClient ? 'telegram-client' : 'telegram-echipa' });
  return { invoice: saved, to: toClient ? 'client' : 'echipa' };
}
