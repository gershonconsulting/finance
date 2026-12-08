/* v2.25.0 — Quotes (read-only view of Xero quotes + Closing companies without a quote). */
(function () {
  'use strict';
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n, cur) => { try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD', maximumFractionDigits: 0 }).format(n || 0); } catch (e) { return String(Math.round(n || 0)); } };
  const fd = (d) => d ? new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '—';
  const COL = { DRAFT: ['#475569', '#f1f5f9', '#cbd5e1'], SENT: ['#0369a1', '#e0f2fe', '#7dd3fc'], ACCEPTED: ['#15803d', '#dcfce7', '#86efac'], DECLINED: ['#b91c1c', '#fee2e2', '#fca5a5'], INVOICED: ['#7c3aed', '#ede9fe', '#c4b5fd'] };
  const pill = (s, t) => { const c = COL[s] || COL.DRAFT; return `<span class="ov-pill" style="color:${c[0]};background:${c[1]};border-color:${c[2]}">${esc(t || s)}</span>`; };
  const kpi = (l, v, s, c) => `<div class="ov-kpi" style="--c:${c}"><div class="ov-kpi-l">${esc(l)}</div><div class="ov-kpi-v">${esc(v)}</div>${s ? `<div class="ov-kpi-s">${esc(s)}</div>` : ''}</div>`;
  let filter = 'ALL', data = null;

  async function load() {
    const el = document.getElementById('ovQuotes'); if (!el) return;
    el.innerHTML = '<div class="ov-card" style="padding:40px;text-align:center;color:#6e6e73"><i class="fas fa-spinner fa-spin mr-2"></i>Reading quotes from Xero…</div>';
    try { const r = await axios.get('/api/quotes'); data = r.data; draw(); }
    catch (e) { el.innerHTML = `<div class="ov-card" style="padding:18px;border-left:4px solid #b91c1c;color:#7f1d1d">${esc(e?.response?.data?.error || e.message || 'Could not load quotes')} <button class="ov-btn" onclick="ovQuotesRefresh()">Retry</button></div>`; }
  }
  function draw() {
    const el = document.getElementById('ovQuotes'); if (!el || !data) return;
    if (data.ok === false) { el.innerHTML = `<div class="ov-card" style="padding:18px;border-left:4px solid #b45309;color:#7c2d12"><strong>Quotes are not available yet.</strong><br>${esc(data.error)}</div>`; return; }
    const s = data.summary, cur = s.currencies[0] || 'USD', st = s.byStatus;
    const rows = data.quotes.filter((q) => filter === 'ALL' || q.status === filter);
    const gaps = data.closing.withoutQuote;
    const why = { 'no-quote': 'No quote in Xero', 'draft-only': 'Draft only — not sent', 'declined-only': 'Declined — needs a new one' };
    el.innerHTML = `
      <div class="ov-head"><div><div class="ov-eyebrow">Quotes · Xero · read-only · ${esc(fd(data.today))}</div>
        <div class="ov-title">${s.out.count} quote${s.out.count === 1 ? '' : 's'} out · ${fmt(s.out.value, cur)} waiting for an answer</div></div>
        <div class="ov-head-actions"><button class="ov-btn" onclick="ovQuotesRefresh()"><i class="fas fa-rotate"></i> Refresh</button></div></div>
      <div class="ov-kpis">
        ${kpi('Out (sent)', String(s.out.count), fmt(s.out.value, cur), '#0369a1')}
        ${kpi('Accepted', String(st.ACCEPTED.count), fmt(st.ACCEPTED.value, cur), '#15803d')}
        ${kpi('Draft', String(st.DRAFT.count), fmt(st.DRAFT.value, cur), '#475569')}
        ${kpi('Declined', String(st.DECLINED.count), fmt(st.DECLINED.value, cur), '#b91c1c')}
        ${kpi('Invoiced', String(st.INVOICED.count), fmt(st.INVOICED.value, cur), '#7c3aed')}
        ${kpi('Closing, no quote', String(gaps.length), `of ${data.closing.total} in Closing`, '#b45309')}
      </div>
      ${s.mixedCurrency ? `<div class="ov-muted" style="font-size:12px;margin-bottom:10px">Several currencies (${esc(s.currencies.join(', '))}): totals add the face amounts without conversion.</div>` : ''}
      <div class="ov-card" style="padding:0;margin-bottom:14px">
        <div class="ov-card-h" style="padding:12px 14px 0"><span><i class="fas fa-handshake" style="color:#b45309"></i> Closing without a quote</span>
          <span class="ov-muted">Streak “GC Pipeline” › 8. Closing · ${data.closing.source === 'streak-live' ? 'live' : 'snapshot of ' + esc(fd(data.closing.asOf))}</span></div>
        ${data.closing.note ? `<div class="ov-muted" style="padding:6px 14px;font-size:12px">${esc(data.closing.note)}</div>` : ''}
        <div style="overflow-x:auto"><table class="ov-table"><thead><tr><th>Company</th><th>Owner</th><th>Xero</th><th class="c">Status</th></tr></thead><tbody>
        ${gaps.map((g) => `<tr><td><strong>${g.url ? `<a class="ov-a" href="${esc(g.url)}" target="_blank" rel="noopener">${esc(g.name)}</a>` : esc(g.name)}</strong></td><td>${esc(g.owner || '—')}</td>
          <td>${g.quotes.length ? g.quotes.map((q) => esc(q.number) + ' ' + pill(q.status)).join(' ') : '<span class="ov-muted">—</span>'}</td><td class="c">${pill(g.reason === 'draft-only' ? 'DRAFT' : 'DECLINED', why[g.reason])}</td></tr>`).join('') || '<tr><td colspan="4" class="ov-muted" style="text-align:center;padding:24px">Every company in Closing has a sent or accepted quote.</td></tr>'}
        </tbody></table></div>
      </div>
      <div class="ov-card" style="padding:0">
        <div class="ov-card-h" style="padding:12px 14px 0"><span>All quotes (${rows.length})</span>
          <span>${['ALL', 'SENT', 'ACCEPTED', 'DRAFT', 'DECLINED', 'INVOICED'].map((f) => `<button class="ov-chip${f === filter ? ' active' : ''}" data-qf="${f}">${f === 'ALL' ? 'All' : f.charAt(0) + f.slice(1).toLowerCase()}</button>`).join(' ')}</span></div>
        <div style="overflow-x:auto"><table class="ov-table"><thead><tr><th>Quote</th><th>Client</th><th>Date</th><th>Expiry</th><th class="c">Status</th><th class="r">Total</th></tr></thead><tbody>
        ${rows.map((q) => `<tr><td><strong>${esc(q.number)}</strong><div class="ov-muted" style="font-size:11px">${esc(q.title)}</div></td><td>${esc(q.client)}</td><td>${fd(q.date)}</td>
          <td>${fd(q.expiry)}${q.expired ? ' ' + pill('DECLINED', 'expired') : ''}</td><td class="c">${pill(q.status)}</td><td class="r"><strong>${fmt(q.total, q.currency)}</strong>${q.currency && q.currency !== cur ? ` <span class="ov-muted">${esc(q.currency)}</span>` : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="ov-muted" style="text-align:center;padding:24px">No quote.</td></tr>'}
        </tbody></table></div>
      </div>`;
    el.querySelectorAll('[data-qf]').forEach((b) => b.addEventListener('click', () => { filter = b.dataset.qf; draw(); }));
  }
  window.ovQuotesRefresh = load;
  document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('.tab-button[data-tab="quotes"]').forEach((b) => b.addEventListener('click', () => {
      const t = document.getElementById('pageTitle'); if (t) t.textContent = 'Quotes';
      if (localStorage.getItem('demo_mode') === '1') { const el = document.getElementById('ovQuotes'); if (el) el.innerHTML = '<div class="ov-card" style="padding:24px">Quotes are not shown in demo mode.</div>'; return; }
      load();
    }));
  });
})();
