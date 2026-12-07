const $ = (id) => document.getElementById(id);

let activeReceipt = null;
let noticeTimeout;

function fmtZmw(ngwee) {
  const zmw = (Number(ngwee || 0) / 100).toFixed(2);
  return `K${Number(zmw).toLocaleString('en-ZM', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function methodLabel(m) {
  if (m === 'mtn') return 'MTN MoMo';
  if (m === 'airtel') return 'Airtel Money';
  if (m === 'cash') return 'Cash';
  return String(m || '').toUpperCase();
}

function paymentStatusLabel(status) {
  if (status === 'confirmed') return 'Received';
  if (status === 'pending') return 'Pending';
  if (status === 'failed') return 'Failed';
  if (status === 'reversed') return 'Reversed';
  return 'Unknown';
}

function methodBadgeHtml(m) {
  const key = String(m || '').toLowerCase();
  if (key === 'mtn') return '<span class="badge badge-mtn">MTN MoMo</span>';
  if (key === 'airtel') return '<span class="badge badge-airtel">Airtel Money</span>';
  if (key === 'cash') return '<span class="badge badge-cash">Cash</span>';
  return `<span class="badge">${escapeHtml(methodLabel(m))}</span>`;
}

function showNotice(text, type = 'ok') {
  const el = $('tenantNotice');
  const icon = type === 'error' ? '!' : type === 'warning' ? '!' : '✓';
  el.innerHTML = `<span class="badge" style="background: rgba(255,255,255,0.2); border: none; color: inherit; min-width: 22px; justify-content: center;" aria-hidden="true">${icon}</span><span class="toast-text">${escapeHtml(text)}</span><button type="button" class="toast-close" aria-label="Dismiss notification">&times;</button>`;
  el.className = `msg toast-msg ${type}`;
  el.classList.remove('hidden');
  el.style.animation = 'none';
  void el.offsetWidth;
  el.style.animation = '';
  const closeBtn = el.querySelector('.toast-close');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      clearTimeout(noticeTimeout);
      el.classList.add('hidden');
    });
  }
  clearTimeout(noticeTimeout);
  noticeTimeout = setTimeout(() => el.classList.add('hidden'), 5000);
}

async function api(path, options = {}) {
  const { headers, ...fetchOptions } = options;
  const res = await fetch(path, {
    ...fetchOptions,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/auth/tenant-login') {
    showLogin();
    throw new Error('Please sign in again');
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function showLogin() {
  $('tenantLoginView').classList.remove('hidden');
  $('tenantDashView').classList.add('hidden');
  $('tenantLogoutBtn').classList.add('hidden');
}

async function showDashboard() {
  $('tenantLoginView').classList.add('hidden');
  $('tenantDashView').classList.remove('hidden');
  $('tenantLogoutBtn').classList.remove('hidden');
  await loadTenantData();
}

function formatOrdinal(day) {
  const n = Number(day);
  if (!Number.isFinite(n)) return String(day);
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  if (n % 10 === 1) return `${n}st`;
  if (n % 10 === 2) return `${n}nd`;
  if (n % 10 === 3) return `${n}rd`;
  return `${n}th`;
}

function renderStatusPill(t) {
  if (t.status === 'overdue') {
    const label = t.daysOverdue === 0 ? 'Due today' : `Overdue · ${t.daysOverdue}d`;
    return `<span class="status-pill status-overdue">${label}</span>`;
  }
  if (t.status === 'partial') {
    const label = t.daysOverdue > 0
      ? `Partial · ${t.daysOverdue}d overdue`
      : t.dueToday
        ? 'Partial · Due today'
        : 'Partial';
    return `<span class="status-pill status-partial">${label}</span>`;
  }
  if (t.status === 'upcoming') {
    if (t.dueToday) {
      return '<span class="status-pill status-partial">Due today</span>';
    }
    const label = t.oldestUnpaidDueDate ? `Due ${t.oldestUnpaidDueDate}` : 'Upcoming';
    return `<span class="status-pill status-upcoming">${escapeHtml(label)}</span>`;
  }
  return '<span class="status-pill status-paid">Paid</span>';
}

async function loadTenantData() {
  const data = await api('/api/tenant/me');
  const t = data.tenant;

  $('tName').textContent = t.fullName;
  $('tMeta').textContent = `${t.roomNumber || 'Room unassigned'} · Due ${formatOrdinal(t.dueDay)} of each month`;
  $('tStatusPill').innerHTML = renderStatusPill(t);

  const rentOwed = Math.max(0, t.rentBalanceNgwee);
  $('tRentOwed').textContent = fmtZmw(rentOwed);
  $('tRentOwed').className = `summary-value ${rentOwed > 0 ? 'amount-due' : 'amount-ok'}`;
  $('tDueInfo').textContent = t.oldestUnpaidDueDate
    ? `Oldest unpaid due: ${t.oldestUnpaidDueDate}`
    : 'All rent charges settled';

  const rentMeter = $('tRentMeter');
  if (rentMeter) {
    const monthly = Math.max(1, Number(t.monthlyRentNgwee || 0));
    const paidPct = rentOwed <= 0 ? 100 : Math.max(6, Math.min(95, Math.round(((monthly - Math.min(rentOwed, monthly)) / monthly) * 100)));
    rentMeter.style.width = `${paidPct}%`;
    rentMeter.className = `meter-fill ${rentOwed > 0 ? 'meter-fill-warn' : 'meter-fill-ok'}`;
  }

  const depOwed = Math.max(0, t.depositBalanceNgwee);
  $('tDepositOwed').textContent = depOwed > 0 ? fmtZmw(depOwed) : 'Settled';
  $('tDepositOwed').className = `summary-value ${depOwed > 0 ? 'amount-due' : 'amount-ok'}`;
  $('tMonthlyRent').textContent = `Monthly rent: ${fmtZmw(t.monthlyRentNgwee)}`;

  const list = $('tPaymentsList');
  if (!data.payments || data.payments.length === 0) {
    list.innerHTML = '<div class="empty-state">No payments recorded yet.</div>';
    return;
  }

  list.innerHTML = data.payments
    .map((p) => {
      const confirmed = p.status === 'confirmed';
      const isVoid = p.status === 'reversed' || p.status === 'failed';
      return `
      <div class="list-item">
        <div>
          <div class="item-title">
            ${p.category === 'deposit' ? 'Security Deposit' : 'Monthly Rent'}
            ${methodBadgeHtml(p.method)}
            <span class="badge ${p.category === 'deposit' ? 'badge-deposit' : 'badge-rent'}">${p.category === 'deposit' ? 'Deposit' : 'Rent'}</span>
            ${p.zraFiscalized ? '<span class="badge badge-fiscal">ZRA fiscalized</span>' : ''}
            ${isVoid ? `<span class="badge badge-void">${escapeHtml(paymentStatusLabel(p.status))}</span>` : ''}
          </div>
          <div class="item-sub">${escapeHtml(p.paidDate)} · ${confirmed ? 'Receipt' : 'Record'}: <strong>${escapeHtml(p.receiptNumber)}</strong></div>
          <div class="item-sub">Status: ${escapeHtml(paymentStatusLabel(p.status))}</div>
          ${p.reference ? `<div class="item-sub">Ref: ${escapeHtml(p.reference)}</div>` : ''}
        </div>
        <div class="item-right">
          <div class="${confirmed ? 'amount-ok' : isVoid ? 'amount-due' : 'muted'}">${fmtZmw(p.amountNgwee)}</div>
          ${confirmed
            ? `<button type="button" class="btn-inline-log" data-tenant-receipt="${p.id}">Receipt</button>`
            : ''}
        </div>
      </div>
    `;
    })
    .join('') + (
      data.hasMorePayments
        ? '<p class="has-more-note">Showing your latest 30 payments. Contact management for older history.</p>'
        : ''
    );
}

function buildReceiptText(r) {
  const lines = [
    `${r.houseName} - PAYMENT RECEIPT`,
    `Receipt No: ${r.receiptNumber}`,
    `Date: ${r.paidDate}`,
    `Tenant: ${r.tenantName}${r.roomNumber ? ` (${r.roomNumber})` : ''}`,
    `For: ${r.category === 'deposit' ? 'Security Deposit' : 'Monthly Rent'}`,
    `Amount Paid: ${fmtZmw(r.amountNgwee)}`,
    `Method: ${methodLabel(r.method)}`,
  ];
  if (r.reference) lines.push(`Reference: ${r.reference}`);
  lines.push(`Rent Balance: ${r.rentBalanceNgwee <= 0 ? 'Settled (K0.00)' : fmtZmw(r.rentBalanceNgwee)}`);
  if (r.fiscalization) {
    lines.push(`Fiscal Invoice Number: ${r.fiscalization.fiscalInvoiceNumber}`);
    lines.push(`SDC ID: ${r.fiscalization.sdcId}`);
    lines.push(`VSDC Timestamp: ${r.fiscalization.vsdcTimestamp}`);
    lines.push(`Fiscal Signature: ${r.fiscalization.fiscalSignature}`);
    lines.push(`ZRA QR URL: ${r.fiscalization.zraQrUrl}`);
  }
  return lines.join('\n');
}

function renderFiscalReceiptBlock(fiscalization) {
  if (!fiscalization) return '';
  return `
    <section class="receipt-fiscal" aria-label="ZRA Smart Invoice verification">
      <h4>ZRA Smart Invoice</h4>
      <img class="receipt-qr" src="${escapeHtml(fiscalization.qrDataUri)}" alt="ZRA fiscal verification QR code" />
      <div class="receipt-rows">
        <div class="receipt-row"><span>SDC ID</span><span>${escapeHtml(fiscalization.sdcId)}</span></div>
        <div class="receipt-row"><span>Fiscal Invoice No.</span><span>${escapeHtml(fiscalization.fiscalInvoiceNumber)}</span></div>
        <div class="receipt-row"><span>VSDC Timestamp</span><span>${escapeHtml(fiscalization.vsdcTimestamp)}</span></div>
        <div class="receipt-fiscal-signature"><span>Fiscal Signature</span><code>${escapeHtml(fiscalization.fiscalSignature)}</code></div>
      </div>
      <a href="${escapeHtml(fiscalization.zraQrUrl)}" target="_blank" rel="noopener noreferrer">Verify on ZRA</a>
    </section>
  `;
}

async function openTenantReceipt(paymentId) {
  try {
    const res = await api(`/api/tenant/me/receipts/${paymentId}`);
    const r = res.receipt;
    activeReceipt = r;

    $('receiptCard').innerHTML = `
      <div class="receipt-head">
        <img src="/logo.svg" alt="" class="receipt-logo" width="32" height="32" />
        <h3 id="receiptTitle">${escapeHtml(r.houseName)}</h3>
        <div class="receipt-no">Receipt #${escapeHtml(r.receiptNumber)}</div>
      </div>
      <div class="receipt-rows">
        <div class="receipt-row"><span>Date</span><span>${escapeHtml(r.paidDate)}</span></div>
        <div class="receipt-row"><span>Received From</span><span>${escapeHtml(r.tenantName)}</span></div>
        <div class="receipt-row"><span>Room</span><span>${escapeHtml(r.roomNumber || '—')}</span></div>
        <div class="receipt-row"><span>Payment For</span><span>${r.category === 'deposit' ? 'Security Deposit' : 'Monthly Rent'}</span></div>
        <div class="receipt-row"><span>Method</span><span>${escapeHtml(methodLabel(r.method))}</span></div>
        ${r.reference ? `<div class="receipt-row"><span>Reference</span><span>${escapeHtml(r.reference)}</span></div>` : ''}
      </div>
      <div class="receipt-total">
        <span>Amount Paid</span>
        <span>${fmtZmw(r.amountNgwee)}</span>
      </div>
      <div class="receipt-rows">
        <div class="receipt-row">
          <span>Remaining Rent Bal</span>
          <span>${r.rentBalanceNgwee <= 0 ? 'Settled (K0.00)' : fmtZmw(r.rentBalanceNgwee)}</span>
        </div>
        <div class="receipt-row">
          <span>Remaining Deposit Bal</span>
          <span>${r.depositBalanceNgwee <= 0 ? 'Settled (K0.00)' : fmtZmw(r.depositBalanceNgwee)}</span>
        </div>
      </div>
      ${renderFiscalReceiptBlock(r.fiscalization)}
    `;
    $('receiptModal').classList.remove('hidden');
    $('receiptCloseBtn').focus();
  } catch (err) {
    showNotice(err.message, 'error');
  }
}

$('tenantLoginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('tenantLoginError').classList.add('hidden');
  try {
    await api('/api/auth/tenant-login', {
      method: 'POST',
      body: JSON.stringify({
        phone: $('tenantLoginPhone').value,
        pin: $('tenantLoginPin').value,
      }),
    });
    $('tenantLoginPin').value = '';
    await showDashboard();
  } catch (err) {
    $('tenantLoginError').textContent = err.message;
    $('tenantLoginError').classList.remove('hidden');
  }
});

$('tenantLogoutBtn').addEventListener('click', async () => {
  try {
    await api('/api/auth/tenant-logout', { method: 'POST' });
    showLogin();
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('tRefreshBtn').addEventListener('click', async () => {
  try {
    await loadTenantData();
    showNotice('Updated');
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

function updateSuggestionCounter() {
  const input = $('tenantSuggestionMessage');
  const chars = $('tenantSuggestionChars');
  const wrap = $('tenantSuggestionCounter');
  if (!input || !chars) return;
  const len = input.value.length;
  chars.textContent = `${len} / 1000`;
  if (wrap) wrap.classList.toggle('is-near', len >= 850);
}

if ($('tenantSuggestionMessage')) {
  $('tenantSuggestionMessage').addEventListener('input', updateSuggestionCounter);
}

$('tenantSuggestionForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const submitButton = form.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  submitButton.classList.add('is-loading');
  try {
    await api('/api/tenant/me/suggestions', {
      method: 'POST',
      body: JSON.stringify({
        category: $('tenantSuggestionCategory').value,
        message: $('tenantSuggestionMessage').value,
      }),
    });
    form.reset();
    updateSuggestionCounter();
    showNotice('Thank you. Your suggestion was sent to management.');
  } catch (err) {
    showNotice(err.message, 'error');
  } finally {
    submitButton.disabled = false;
    submitButton.classList.remove('is-loading');
  }
});

let lastFocusedBeforeReceipt = null;

function closeTenantReceiptModal() {
  $('receiptModal').classList.add('hidden');
  if (lastFocusedBeforeReceipt && typeof lastFocusedBeforeReceipt.focus === 'function') {
    lastFocusedBeforeReceipt.focus();
  }
  lastFocusedBeforeReceipt = null;
}

$('tPaymentsList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-tenant-receipt]');
  if (btn) {
    lastFocusedBeforeReceipt = btn;
    openTenantReceipt(btn.dataset.tenantReceipt);
  }
});

$('receiptCloseBtn').addEventListener('click', closeTenantReceiptModal);

$('receiptModal').addEventListener('click', (e) => {
  if (e.target === $('receiptModal')) {
    closeTenantReceiptModal();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('receiptModal').classList.contains('hidden')) {
    closeTenantReceiptModal();
  }
});

$('receiptPrintBtn').addEventListener('click', () => window.print());

$('receiptShareBtn').addEventListener('click', async () => {
  if (!activeReceipt) return;
  const text = buildReceiptText(activeReceipt);
  if (navigator.share) {
    try {
      await navigator.share({ title: `Receipt ${activeReceipt.receiptNumber}`, text });
      return;
    } catch {
      // Fall through to clipboard
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    showNotice('Receipt copied to clipboard');
  } catch {
    showNotice('Could not copy automatically — use Print / PDF', 'error');
  }
});

(async function init() {
  try {
    const me = await api('/api/auth/tenant-me');
    if (me.authenticated) {
      await showDashboard();
    } else {
      showLogin();
    }
  } catch {
    showLogin();
  }
})();
