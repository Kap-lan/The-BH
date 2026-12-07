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

function showNotice(text, type = 'ok') {
  const el = $('tenantNotice');
  el.textContent = text;
  el.className = `msg ${type}`;
  el.classList.remove('hidden');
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

function renderStatusPill(t) {
  if (t.status === 'overdue') {
    const label = t.daysOverdue === 0 ? 'Due today' : `Overdue · ${t.daysOverdue}d`;
    return `<span class="status-pill status-overdue">${label}</span>`;
  }
  if (t.status === 'partial') {
    const label = t.daysOverdue > 0 ? `Partial · ${t.daysOverdue}d overdue` : 'Partial';
    return `<span class="status-pill status-partial">${label}</span>`;
  }
  if (t.status === 'upcoming') {
    const label = t.oldestUnpaidDueDate ? `Due ${t.oldestUnpaidDueDate}` : 'Upcoming';
    return `<span class="status-pill status-upcoming">${escapeHtml(label)}</span>`;
  }
  return '<span class="status-pill status-paid">Paid</span>';
}

async function loadTenantData() {
  const data = await api('/api/tenant/me');
  const t = data.tenant;

  $('tName').textContent = t.fullName;
  $('tMeta').textContent = `${t.roomNumber || 'Room unassigned'} · Due ${t.dueDay}th of each month`;
  $('tStatusPill').innerHTML = renderStatusPill(t);

  const rentOwed = Math.max(0, t.rentBalanceNgwee);
  $('tRentOwed').textContent = fmtZmw(rentOwed);
  $('tRentOwed').className = `summary-value ${rentOwed > 0 ? 'amount-due' : 'amount-ok'}`;
  $('tDueInfo').textContent = t.oldestUnpaidDueDate
    ? `Oldest unpaid due: ${t.oldestUnpaidDueDate}`
    : 'All rent charges settled';

  const depOwed = Math.max(0, t.depositBalanceNgwee);
  $('tDepositOwed').textContent = depOwed > 0 ? fmtZmw(depOwed) : 'Settled';
  $('tDepositOwed').className = `summary-value ${depOwed > 0 ? 'amount-due' : 'amount-ok'}`;
  $('tMonthlyRent').textContent = `Monthly rent: ${fmtZmw(t.monthlyRentNgwee)}`;

  const list = $('tPaymentsList');
  if (!data.payments || data.payments.length === 0) {
    list.innerHTML = '<p class="muted">No payments recorded yet.</p>';
    return;
  }

  list.innerHTML = data.payments
    .map((p) => {
      const confirmed = p.status === 'confirmed';
      return `
      <div class="list-item">
        <div>
          <div class="item-title">
            ${p.category === 'deposit' ? 'Security Deposit' : 'Monthly Rent'}
            <span class="badge">${escapeHtml(p.method)}</span>
            ${p.zraFiscalized ? '<span class="badge">ZRA fiscalized</span>' : ''}
          </div>
          <div class="item-sub">${escapeHtml(p.paidDate)} · ${confirmed ? 'Receipt' : 'Record'}: <strong>${escapeHtml(p.receiptNumber)}</strong></div>
          <div class="item-sub">Status: ${escapeHtml(paymentStatusLabel(p.status))}</div>
          ${p.reference ? `<div class="item-sub">Ref: ${escapeHtml(p.reference)}</div>` : ''}
        </div>
        <div class="item-right">
          <div class="${confirmed ? 'amount-ok' : 'muted'}">${fmtZmw(p.amountNgwee)}</div>
          ${confirmed
            ? `<button type="button" class="btn-inline-log" data-tenant-receipt="${p.id}">Receipt</button>`
            : ''}
        </div>
      </div>
    `;
    })
    .join('');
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

$('tenantSuggestionForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const submitButton = form.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  try {
    await api('/api/tenant/me/suggestions', {
      method: 'POST',
      body: JSON.stringify({
        category: $('tenantSuggestionCategory').value,
        message: $('tenantSuggestionMessage').value,
      }),
    });
    form.reset();
    showNotice('Thank you. Your suggestion was sent to management.');
  } catch (err) {
    showNotice(err.message, 'error');
  } finally {
    submitButton.disabled = false;
  }
});

$('tPaymentsList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-tenant-receipt]');
  if (btn) openTenantReceipt(btn.dataset.tenantReceipt);
});

$('receiptCloseBtn').addEventListener('click', () => {
  $('receiptModal').classList.add('hidden');
});

$('receiptModal').addEventListener('click', (e) => {
  if (e.target === $('receiptModal')) {
    $('receiptModal').classList.add('hidden');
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
