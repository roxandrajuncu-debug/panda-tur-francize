// /api/invoices — facturile CRM-ului. Doar pentru echipă (același login ca panoul).
//   GET                         lista facturilor
//   GET  ?leadId=…              factura activă a clientului (sau null)
//   GET  ?id=…&pdf=1            PDF-ul (se deschide din fișă)
//   POST {leadId}               emite factura (dacă există deja, o întoarce pe aceea — fără dubluri)
//   POST ?id=…&action=send      trimite PDF-ul în Telegram (clientului sau echipei)
//   POST ?id=…&action=paid      marchează achitată → clientul trece în „Achitat”
import { isAuthed } from '../lib/auth.js';
import { send, readBody, queryParam, handleError } from '../lib/http.js';
import { getLead, listInvoices, getInvoice, activeInvoiceForLead } from '../lib/store.js';
import { ensureInvoice, markPaid, invoicePdf, sendInvoiceTelegram, invoiceLabel } from '../lib/invoices.js';

const NO_TABLE = 'Tabelul de facturi nu există încă: rulează supabase/migrare-dz4-facturi.sql în Supabase → SQL Editor.';

export default async function handler(req, res) {
  if (!isAuthed(req)) return send(res, 401, { error: 'Autentificare necesară' });
  try {
    const id = queryParam(req, 'id');

    if (req.method === 'GET') {
      if (id && queryParam(req, 'pdf')) {
        const inv = await getInvoice(id);
        if (!inv) return send(res, 404, { error: 'Factura nu există' });
        const pdf = await invoicePdf(inv);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="Factura-${invoiceLabel(inv.number)}.pdf"`);
        res.setHeader('Cache-Control', 'no-store');
        return res.end(Buffer.from(pdf));
      }
      const leadId = queryParam(req, 'leadId');
      if (leadId) return send(res, 200, { invoice: await activeInvoiceForLead(leadId) });
      return send(res, 200, { invoices: await listInvoices() });
    }

    if (req.method === 'POST') {
      if (!id) {
        const body = await readBody(req);
        const lead = body.leadId ? await getLead(String(body.leadId)) : null;
        if (!lead) return send(res, 404, { error: 'Clientul nu există' });
        const r = await ensureInvoice(lead, { auto: false });
        return send(res, r.created ? 201 : 200, r);
      }
      const inv = await getInvoice(id);
      if (!inv) return send(res, 404, { error: 'Factura nu există' });
      const action = queryParam(req, 'action');
      if (action === 'send') return send(res, 200, await sendInvoiceTelegram(inv, await invoicePdf(inv)));
      if (action === 'paid') return send(res, 200, await markPaid(inv));
      return send(res, 400, { error: 'Acțiune necunoscută' });
    }

    send(res, 405, { error: 'Metodă nepermisă' }, { Allow: 'GET, POST' });
  } catch (err) {
    if (/invoices/.test(err.message) && /schema cache|does not exist|relation/i.test(err.message)) return send(res, 503, { error: NO_TABLE });
    handleError(res, err);
  }
}
