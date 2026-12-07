const state = {
  rooms: [],
  managedRooms: [],
  tenants: [],
  payments: [],
  expenses: [],
  invoices: [],
  deposits: [],
  suggestions: [],
  zraProfile: null,
  zraReturn: null,
  dashboard: null,
  statusFilter: 'all',
  roomFilterId: null,
  activeReceipt: null,
  smsTemplates: [],
  smsLogs: [],
  smsMode: 'mock',
};

const $ = (id) => document.getElementById(id);
let noticeTimeout;

function fmtZmw(ngwee) {
  const zmw = (Number(ngwee || 0) / 100).toFixed(2);
  return `K${Number(zmw).toLocaleString('en-ZM', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function todayIso() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function lusakaYearMonth() {
  const parts = new Intl.DateTimeFormat('en-ZM', {
    timeZone: 'Africa/Lusaka',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  return year && month ? `${year}-${month}` : todayIso().slice(0, 7);
}

function renderInvoices() {
  const list = $('invoicesList');
  if (state.invoices.length === 0) {
    list.innerHTML = '<p class="muted">No invoices created yet.</p>';
  } else {
    list.innerHTML = state.invoices
      .map((invoice) => {
        const lines = Array.isArray(invoice.lines) ? invoice.lines : [];
        const creditNotes = Array.isArray(invoice.credit_notes) ? invoice.credit_notes : [];
        return `
          <div class="list-item">
            <div>
              <div class="item-title">${escapeHtml(invoice.invoice_number || 'Draft invoice')} <span class="badge">${escapeHtml(invoice.status)}</span></div>
              <div class="item-sub">${escapeHtml(invoice.tenantName)} · ${escapeHtml(invoice.billing_period_start)} to ${escapeHtml(invoice.billing_period_end)} · Due ${escapeHtml(invoice.due_date)}</div>
              <div class="item-sub">${lines.map((line) => escapeHtml(line.description)).join(' · ')}</div>
              <div class="item-sub">Paid ${fmtZmw(invoice.paid_ngwee)} · Credited ${fmtZmw(invoice.credited_ngwee)}</div>
              ${invoice.zra_fiscalized ? `<div class="item-sub">Fiscalized · ${escapeHtml(invoice.fiscal_invoice_number || '')}</div>` : ''}
              ${creditNotes.map((note) => `
                <div class="item-sub">Credit ${escapeHtml(note.number || 'draft')} · ${fmtZmw(Number(note.amountNgwee) + Number(note.vatAmountNgwee))} · ${escapeHtml(note.reason)}
                  ${note.status === 'DRAFT' ? `<button type="button" class="btn-small" data-issue-credit-note="${note.id}">Issue credit note</button>` : ''}
                </div>
              `).join('')}
            </div>
            <div class="item-right">
              <div class="amount-ok">${fmtZmw(invoice.total_ngwee)}</div>
              ${invoice.status === 'DRAFT' ? `<button type="button" class="btn-small" data-issue-invoice="${invoice.id}">Issue invoice</button>` : ''}
              ${state.zraProfile?.fiscalizationEnabled && invoice.status !== 'DRAFT' && !invoice.zra_fiscalized ? `<button type="button" class="btn-small" data-fiscalize-invoice="${invoice.id}">Fiscalize</button>` : ''}
            </div>
          </div>
        `;
      })
      .join('');
  }

  const creditSelect = $('creditInvoice');
  const eligibleInvoices = state.invoices.filter((invoice) =>
    invoice.status !== 'DRAFT' && invoice.status !== 'VOIDED_BY_CREDIT_NOTE'
  );
  creditSelect.innerHTML = eligibleInvoices.length
    ? eligibleInvoices.map((invoice) => `<option value="${invoice.id}">${escapeHtml(invoice.invoice_number)} · ${escapeHtml(invoice.tenantName)}</option>`).join('')
    : '<option value="">No issued invoices available</option>';
}

function renderFinanceTenantSelects() {
  const options = state.tenants.length
    ? state.tenants.map((tenant) => `<option value="${tenant.id}">${escapeHtml(tenant.fullName)} · ${escapeHtml(tenant.roomNumber || 'Unassigned')}</option>`).join('')
    : '<option value="">Add a tenant first</option>';
  $('invoiceTenant').innerHTML = options;
  $('depositTenant').innerHTML = options;
}

function switchTab(tabId) {
  document.querySelectorAll('.tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabId);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('hidden', p.id !== tabId);
  });
}

function showNotice(text, type = 'ok') {
  const el = $('globalNotice');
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
  if (res.status === 401 && path !== '/api/auth/login') {
    showLogin();
    throw new Error('Please sign in again');
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function showLogin() {
  $('loginView').classList.remove('hidden');
  $('appView').classList.add('hidden');
  $('logoutBtn').classList.add('hidden');
}

async function showApp() {
  $('loginView').classList.add('hidden');
  $('appView').classList.remove('hidden');
  $('logoutBtn').classList.remove('hidden');
  const today = todayIso();
  $('payDate').value = today;
  $('tenantMoveIn').value = today;
  $('expenseDate').value = today;
  $('depositAdjustmentDate').value = today;
  $('generateMonth').value = today.slice(0, 7);
  if (!$('zraMonth').value) $('zraMonth').value = lusakaYearMonth();
  if (!$('dashMonth').value) $('dashMonth').value = today.slice(0, 7);
  if (!$('invoicePeriodStart').value || !$('invoicePeriodEnd').value || !$('invoiceDueDate').value) {
    const [year, month] = today.slice(0, 7).split('-').map(Number);
    $('invoicePeriodStart').value = `${today.slice(0, 7)}-01`;
    $('invoicePeriodEnd').value = `${today.slice(0, 7)}-${String(new Date(year, month, 0).getDate()).padStart(2, '0')}`;
    $('invoiceDueDate').value = `${today.slice(0, 7)}-08`;
  }
  try {
    await loadAll();
  } catch (err) {
    showNotice(err.message, 'error');
  }
}

function renderZraReturn(report) {
  state.zraReturn = report;
  $('zraReturnError').classList.add('hidden');
  $('zraGrossRent').textContent = fmtZmw(report.grossRentCollectedNgwee);
  $('zraForfeitures').textContent = fmtZmw(report.taxableForfeituresNgwee);
  $('zraYtdRent').textContent = fmtZmw(report.ytdRentNgwee);
  $('zraTaxDue').textContent = fmtZmw(report.taxDueNgwee);
  $('zraReturnMeta').textContent =
    `${report.landlordLegalName || 'Legal name not set'} · PACRA ${report.pacraRegNo || 'not set'} · TPIN ${report.tpin || 'not set'} · ${report.paymentCount} rent payment(s) · Filing deadline: ${report.filingDeadlineLabel}`;
  const notice = $('zraNilReturnNotice');
  if (report.nilReturnRequired) {
    notice.textContent = report.nilReturnNotice;
    notice.classList.remove('hidden');
  } else {
    notice.classList.add('hidden');
  }
  const month = encodeURIComponent(report.month);
  $('zraCsvExport').href = `/api/zra/returns/${month}/export?format=csv`;
  $('zraJsonExport').href = `/api/zra/returns/${month}/export?format=json`;
}

function renderZraProfile(profile) {
  state.zraProfile = profile;
  $('zraLegalName').value = profile.legalName || '';
  $('zraPacraRegNo').value = profile.pacraRegNo || '';
  $('zraTpin').value = profile.tpin || '';
  $('zraFiscalizationEnabled').checked = Boolean(profile.fiscalizationEnabled);
  $('zraFiscalizationMode').value = profile.fiscalizationMode || 'mock';
  renderInvoices();
}

async function loadZraReturn() {
  const month = $('zraMonth').value || lusakaYearMonth();
  $('zraReturnError').classList.add('hidden');
  try {
    const result = await api(`/api/zra/returns?month=${encodeURIComponent(month)}`);
    renderZraReturn(result.report);
  } catch (err) {
    $('zraReturnError').textContent = `ZRA return unavailable: ${err.message}`;
    $('zraReturnError').classList.remove('hidden');
    throw err;
  }
}

async function loadAll() {
  const dashMonth = $('dashMonth').value || todayIso().slice(0, 7);
  const zraMonth = $('zraMonth').value || lusakaYearMonth();
  const [dashResult, roomsResult, tenantsResult, paymentsResult, managedRoomsResult, expensesResult, invoicesResult, depositsResult, zraProfileResult, zraReturnResult, suggestionsResult] = await Promise.allSettled([
    api(`/api/dashboard?month=${encodeURIComponent(dashMonth)}`),
    api('/api/rooms'),
    api('/api/tenants'),
    api('/api/payments'),
    api('/api/rooms?includeInactive=true'),
    api('/api/expenses'),
    api('/api/invoices'),
    api('/api/deposits'),
    api('/api/zra/profile'),
    api(`/api/zra/returns?month=${encodeURIComponent(zraMonth)}`),
    api('/api/suggestions'),
  ]);

  const errors = [];
  const errorMessage = (result) =>
    result.reason instanceof Error ? result.reason.message : String(result.reason);

  if (zraProfileResult.status === 'fulfilled') {
    renderZraProfile(zraProfileResult.value.profile);
  } else {
    state.zraProfile = null;
    errors.push(`ZRA profile: ${errorMessage(zraProfileResult)}`);
  }

  if (zraReturnResult.status === 'fulfilled') {
    renderZraReturn(zraReturnResult.value.report);
  } else {
    $('zraReturnError').textContent = `ZRA return unavailable: ${errorMessage(zraReturnResult)}`;
    $('zraReturnError').classList.remove('hidden');
    errors.push(`ZRA return: ${errorMessage(zraReturnResult)}`);
  }

  if (dashResult.status === 'fulfilled') {
    state.dashboard = dashResult.value;
    renderDashboard();
  } else {
    state.dashboard = null;
    $('dashRoomsList').innerHTML = `<p class="muted">Dashboard unavailable: ${escapeHtml(errorMessage(dashResult))}</p>`;
    $('dashTenantsList').innerHTML = '<p class="muted">Dashboard tenant status unavailable.</p>';
    errors.push(`Dashboard: ${errorMessage(dashResult)}`);
  }

  if (roomsResult.status === 'fulfilled') {
    state.rooms = roomsResult.value.rooms || [];
    renderRooms();
  } else {
    state.rooms = [];
    $('roomsList').innerHTML = `<p class="muted">Rooms unavailable: ${escapeHtml(errorMessage(roomsResult))}</p>`;
    $('tenantRoom').innerHTML = '<option value="">Rooms could not be loaded</option>';
    errors.push(`Rooms: ${errorMessage(roomsResult)}`);
  }

  if (managedRoomsResult.status === 'fulfilled') {
    state.managedRooms = managedRoomsResult.value.rooms || [];
    renderManagedRooms();
  } else {
    state.managedRooms = [];
    $('managedRoomsList').innerHTML = `<p class="muted">Room management unavailable: ${escapeHtml(errorMessage(managedRoomsResult))}</p>`;
    errors.push(`Room management: ${errorMessage(managedRoomsResult)}`);
  }

  if (tenantsResult.status === 'fulfilled') {
    state.tenants = tenantsResult.value.tenants || [];
    renderTenants();
    renderTenantSelect();
    renderFinanceTenantSelects();
  } else {
    state.tenants = [];
    $('tenantsList').innerHTML = `<p class="muted">Tenants unavailable: ${escapeHtml(errorMessage(tenantsResult))}</p>`;
    $('payTenant').innerHTML = '<option value="">Tenants could not be loaded</option>';
    $('tenantBalanceBox').classList.add('hidden');
    errors.push(`Tenants: ${errorMessage(tenantsResult)}`);
  }

  if (paymentsResult.status === 'fulfilled') {
    state.payments = paymentsResult.value.payments || [];
    renderPayments();
  } else {
    state.payments = [];
    $('paymentsList').innerHTML = `<p class="muted">Payments unavailable: ${escapeHtml(errorMessage(paymentsResult))}</p>`;
    errors.push(`Payments: ${errorMessage(paymentsResult)}`);
  }

  if (expensesResult.status === 'fulfilled') {
    state.expenses = expensesResult.value.expenses || [];
    renderExpenses();
  } else {
    state.expenses = [];
    $('expensesList').innerHTML = `<p class="muted">Expenses unavailable: ${escapeHtml(errorMessage(expensesResult))}</p>`;
    errors.push(`Expenses: ${errorMessage(expensesResult)}`);
  }

  if (invoicesResult.status === 'fulfilled') {
    state.invoices = invoicesResult.value.invoices || [];
    renderInvoices();
  } else {
    state.invoices = [];
    $('invoicesList').innerHTML = `<p class="muted">Invoices unavailable: ${escapeHtml(errorMessage(invoicesResult))}</p>`;
    errors.push(`Invoices: ${errorMessage(invoicesResult)}`);
  }

  if (depositsResult.status === 'fulfilled') {
    state.deposits = depositsResult.value.deposits || [];
    renderDepositLedgers();
  } else {
    state.deposits = [];
    $('depositLedgerList').innerHTML = `<p class="muted">Deposit ledger unavailable: ${escapeHtml(errorMessage(depositsResult))}</p>`;
    errors.push(`Deposit ledger: ${errorMessage(depositsResult)}`);
  }

  if (suggestionsResult.status === 'fulfilled') {
    state.suggestions = suggestionsResult.value.suggestions || [];
    renderTenantSuggestions();
  } else {
    state.suggestions = [];
    $('tenantSuggestionsList').innerHTML = `<p class="muted">Suggestions unavailable: ${escapeHtml(errorMessage(suggestionsResult))}</p>`;
    errors.push(`Suggestions: ${errorMessage(suggestionsResult)}`);
  }

  await loadSmsData();
  if (errors.length > 0) {
    throw new Error(errors.join(' · '));
  }
}

async function refreshAfterMutation(successMessage) {
  try {
    await loadAll();
    showNotice(successMessage);
  } catch (err) {
    showNotice(`${successMessage} Refresh failed: ${err.message}`, 'warning');
  }
}

async function loadSmsData() {
  try {
    const [tplRes, logRes] = await Promise.all([
      api('/api/sms/templates'),
      api('/api/sms/logs'),
    ]);
    state.smsTemplates = tplRes.templates || [];
    state.smsMode = tplRes.mode || 'mock';
    state.smsLogs = logRes.logs || [];
    renderSmsSection();
  } catch (err) {
    $('smsTemplatesList').innerHTML = `<p class="muted">SMS not initialized yet (${escapeHtml(err.message)}). Run <code>npm run seed</code> to create SMS tables.</p>`;
  }
}

function renderRooms() {
  const list = $('roomsList');
  const select = $('tenantRoom');
  if (state.rooms.length === 0) {
    list.innerHTML = '<p class="muted">No rooms added yet.</p>';
    select.innerHTML = '<option value="">Add a room first</option>';
    return;
  }

  list.innerHTML = state.rooms
    .map((r) => {
      const availableBeds = Math.max(0, r.capacity - r.occupied_count);
      return `
        <div class="list-item">
          <div>
            <div class="item-title">${escapeHtml(r.room_number)}</div>
            <div class="item-sub">${availableBeds} of ${r.capacity} beds available · ${r.occupied_count} occupied</div>
          </div>
          <div class="item-right">
            <div class="item-title">${fmtZmw(r.monthly_rent_ngwee)}/mo</div>
            <div class="item-sub">Deposit: ${fmtZmw(r.default_deposit_ngwee)}</div>
            ${
              availableBeds > 0
                ? `<button type="button" class="btn-small" data-add-tenant-room="${r.id}">Add tenant</button>`
                : '<span class="badge">Full</span>'
            }
          </div>
        </div>
      `;
    })
    .join('');

  select.innerHTML = state.rooms
    .map((r) => {
      const full = r.occupied_count >= r.capacity;
      return `<option value="${r.id}" data-deposit="${(r.default_deposit_ngwee / 100).toFixed(2)}" ${full ? 'disabled' : ''}>
        ${escapeHtml(r.room_number)} (${r.occupied_count}/${r.capacity} beds) - ${fmtZmw(r.monthly_rent_ngwee)}${full ? ' [FULL]' : ''}
      </option>`;
    })
    .join('');

  syncDefaultDeposit();
}

function renderManagedRooms() {
  const list = $('managedRoomsList');
  if (state.managedRooms.length === 0) {
    list.innerHTML = '<p class="muted">No rooms added yet.</p>';
    return;
  }

  list.innerHTML = state.managedRooms
    .map((r) => `
      <div class="list-item">
        <div>
          <div class="item-title">
            ${escapeHtml(r.room_number)}
            ${r.is_active ? '' : '<span class="badge">Inactive</span>'}
          </div>
          <div class="item-sub">${r.occupied_count}/${r.capacity} beds occupied · ${fmtZmw(r.monthly_rent_ngwee)}/mo</div>
          <div class="item-sub">Deposit: ${fmtZmw(r.default_deposit_ngwee)}</div>
        </div>
        <div class="item-right">
          <button type="button" class="btn-danger-link" data-delete-room="${r.id}" data-room-name="${escapeHtml(r.room_number)}">Delete room</button>
        </div>
      </div>
    `)
    .join('');
}

$('roomsList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-add-tenant-room]');
  if (!btn) return;

  const roomId = btn.dataset.addTenantRoom;
  const room = state.rooms.find((r) => String(r.id) === roomId);
  if (!room || room.occupied_count >= room.capacity) return;

  $('tenantRoom').value = roomId;
  syncDefaultDeposit();
  $('tenantForm').classList.remove('hidden');
  $('tenantForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('tenantName').focus();
});

$('invoiceForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/invoices', {
      method: 'POST',
      body: JSON.stringify({
        tenantId: $('invoiceTenant').value,
        periodStart: $('invoicePeriodStart').value,
        periodEnd: $('invoicePeriodEnd').value,
        dueDate: $('invoiceDueDate').value,
        lines: [{
          lineType: 'rent',
          description: 'Residential rent',
          amountZmw: Number($('invoiceRentAmount').value),
        }],
      }),
    });
    $('invoiceRentAmount').value = '';
    await refreshAfterMutation('Invoice draft saved. Review it and issue it when ready.');
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('creditNoteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api(`/api/invoices/${$('creditInvoice').value}/credit-notes`, {
      method: 'POST',
      body: JSON.stringify({
        amountZmw: Number($('creditAmount').value),
        vatAmountZmw: Number($('creditVatAmount').value),
        reason: $('creditReason').value,
      }),
    });
    $('creditAmount').value = '';
    $('creditVatAmount').value = '0';
    $('creditReason').value = '';
    await refreshAfterMutation('Credit note draft saved. Issue it from the invoice history.');
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('managedRoomsList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-delete-room]');
  if (!btn) return;

  const roomId = btn.dataset.deleteRoom;
  const roomName = btn.dataset.roomName;
  const confirmed = confirm(
    `Permanently delete ${roomName}?\n\nRooms with tenant or charge history cannot be deleted.`
  );
  if (!confirmed) return;

  try {
    await api(`/api/rooms/${roomId}`, { method: 'DELETE' });
    await refreshAfterMutation(`${roomName} deleted`);
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

function syncDefaultDeposit() {
  const select = $('tenantRoom');
  const opt = select.options[select.selectedIndex];
  if (opt && opt.dataset.deposit) {
    $('tenantDeposit').value = opt.dataset.deposit;
  }
}

function renderTenantSelect() {
  const select = $('payTenant');
  const current = select.value;
  if (state.tenants.length === 0) {
    select.innerHTML = '<option value="">No active tenants yet</option>';
    $('tenantBalanceBox').classList.add('hidden');
    return;
  }
  select.innerHTML =
    '<option value="">Select tenant...</option>' +
    state.tenants
      .map(
        (t) =>
          `<option value="${t.id}">${escapeHtml(t.fullName)} (${escapeHtml(t.roomNumber || 'No room')}) — Owes ${fmtZmw(t.totalBalanceNgwee)}</option>`
      )
      .join('');
  if (current && state.tenants.some((t) => t.id === current)) {
    select.value = current;
  }
  updateSelectedTenantBalance();
}

function updateSelectedTenantBalance() {
  const id = $('payTenant').value;
  const box = $('tenantBalanceBox');
  const tenant = state.tenants.find((t) => t.id === id);
  if (!tenant) {
    box.classList.add('hidden');
    return;
  }
  box.innerHTML = `
    <div><strong>${escapeHtml(tenant.fullName)}</strong> · ${escapeHtml(tenant.roomNumber || '')}</div>
    <div class="item-sub">
      Rent owed: <strong>${fmtZmw(tenant.rentBalanceNgwee)}</strong>
      (Charged ${fmtZmw(tenant.rentChargedNgwee)} − Paid ${fmtZmw(tenant.rentPaidNgwee)})
    </div>
    <div class="item-sub">
      Deposit owed: <strong>${fmtZmw(tenant.depositBalanceNgwee)}</strong>
      (Charged ${fmtZmw(tenant.depositChargedNgwee)} − Paid ${fmtZmw(tenant.depositPaidNgwee)})
    </div>
  `;
  box.classList.remove('hidden');
}

function renderTenants() {
  const list = $('tenantsList');
  if (state.tenants.length === 0) {
    list.innerHTML = '<p class="muted">No active tenants yet.</p>';
    return;
  }
  list.innerHTML = state.tenants
    .map((t) => {
      const owes = t.totalBalanceNgwee > 0;
      return `
        <div class="list-item">
          <div>
            <div class="item-title">${escapeHtml(t.fullName)} <span class="badge">${escapeHtml(t.roomNumber || 'Unassigned')}</span></div>
            <div class="item-sub">${t.phone ? `<a href="tel:${escapeHtml(t.phone)}">${escapeHtml(t.phone)}</a>` : 'No phone'} · Due day: ${t.dueDay}th</div>
            <div class="item-sub">Rent bal: ${fmtZmw(t.rentBalanceNgwee)} · Deposit bal: ${fmtZmw(t.depositBalanceNgwee)} · ${t.hasPin ? 'PIN set' : 'No PIN'}</div>
            <div class="tenant-actions-inline">
              <button type="button" class="btn-pin-link" data-reset-pin="${t.id}" data-tenant-name="${escapeHtml(t.fullName)}">${t.hasPin ? 'Reset PIN' : 'Set PIN'}</button>
              <button type="button" class="btn-danger-link" data-delete-tenant="${t.id}" data-tenant-name="${escapeHtml(t.fullName)}">Remove tenant</button>
            </div>
          </div>
          <div class="item-right">
            <div class="${owes ? 'amount-due' : 'amount-ok'}">${owes ? fmtZmw(t.totalBalanceNgwee) : 'Settled'}</div>
            <div class="item-sub">${owes ? 'Total owed' : fmtZmw(t.totalBalanceNgwee)}</div>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderTenantSuggestions() {
  const list = $('tenantSuggestionsList');
  if (state.suggestions.length === 0) {
    list.innerHTML = '<p class="muted">No suggestions have been submitted yet.</p>';
    return;
  }

  const categoryLabels = {
    maintenance: 'Maintenance',
    billing: 'Rent or billing',
    facilities: 'Facilities',
    other: 'Other',
  };
  list.innerHTML = state.suggestions
    .map((suggestion) => {
      const date = new Date(suggestion.createdAt).toLocaleString('en-ZM', {
        timeZone: 'Africa/Lusaka',
        dateStyle: 'medium',
        timeStyle: 'short',
      });
      const statusClass = suggestion.status === 'reviewed' ? 'status-paid' : 'status-upcoming';
      const statusLabel = suggestion.status === 'reviewed' ? 'Reviewed' : 'New';
      return `
        <div class="list-item suggestion-item">
          <div class="suggestion-content">
            <div class="item-title">
              ${escapeHtml(categoryLabels[suggestion.category] || 'Other')}
              <span class="status-pill ${statusClass}">${statusLabel}</span>
            </div>
            <div class="item-sub">${escapeHtml(suggestion.tenantName)}${suggestion.roomNumber ? ` · ${escapeHtml(suggestion.roomNumber)}` : ''} · ${escapeHtml(date)}</div>
            <div class="suggestion-message">${escapeHtml(suggestion.message)}</div>
          </div>
          ${suggestion.status === 'new'
            ? `<button type="button" class="btn-small" data-review-suggestion="${escapeHtml(suggestion.id)}">Mark reviewed</button>`
            : ''}
        </div>
      `;
    })
    .join('');
}

async function loadTenantSuggestions() {
  const res = await api('/api/suggestions');
  state.suggestions = res.suggestions || [];
  renderTenantSuggestions();
}

function renderPayments() {
  const list = $('paymentsList');
  if (state.payments.length === 0) {
    list.innerHTML = '<p class="muted">No payments logged yet.</p>';
    return;
  }
  list.innerHTML = state.payments
    .map((p) => {
      const dateStr = (p.paidAt || '').slice(0, 10);
      return `
        <div class="list-item">
          <div>
            <div class="item-title">${escapeHtml(p.tenantName)} <span class="badge">${escapeHtml(p.method)}</span> <span class="badge">${escapeHtml(p.category)}</span></div>
            <div class="item-sub">${dateStr} · Receipt: <strong>${escapeHtml(p.receiptNumber)}</strong></div>
            ${p.reference ? `<div class="item-sub">Ref: ${escapeHtml(p.reference)}</div>` : ''}
            ${p.notes ? `<div class="item-sub">${escapeHtml(p.notes)}</div>` : ''}
            ${p.category === 'rent' && p.status === 'confirmed' ? `<div class="item-sub">ZRA reserve: ${fmtZmw(p.taxWithheldNgwee)} · YTD rent: ${fmtZmw(p.ytdRentAfterNgwee)}</div>` : ''}
          </div>
          <div class="item-right">
            <div class="amount-ok">${fmtZmw(p.amountNgwee)}</div>
            <div class="item-sub">${escapeHtml(p.roomNumber || '')}</div>
            <div class="item-sub">${escapeHtml(p.status)}</div>
            <button type="button" class="btn-inline-log" data-open-receipt="${p.id}">Receipt</button>
            ${p.status === 'confirmed' ? `<button type="button" class="btn-danger-link" data-reverse-payment="${p.id}">Reverse</button>` : ''}
          </div>
        </div>
      `;
    })
    .join('');
}

function renderExpenses() {
  const list = $('expensesList');
  if (state.expenses.length === 0) {
    list.innerHTML = '<p class="muted">No expenses recorded yet.</p>';
    return;
  }
  list.innerHTML = state.expenses
    .map((expense) => `
      <div class="list-item">
        <div>
          <div class="item-title">${escapeHtml(expense.category)}</div>
          <div class="item-sub">${escapeHtml(expense.expense_date)}${expense.notes ? ` · ${escapeHtml(expense.notes)}` : ''}</div>
        </div>
        <div class="item-right"><div class="amount-due">${fmtZmw(expense.amount_ngwee)}</div></div>
      </div>
    `)
    .join('');
}

function renderDepositLedgers() {
  const list = $('depositLedgerList');
  if (state.deposits.length === 0) {
    list.innerHTML = '<p class="muted">No security deposits have been recorded.</p>';
    return;
  }
  list.innerHTML = state.deposits.map((deposit) => {
    const transactions = Array.isArray(deposit.transactions) ? deposit.transactions : [];
    return `
      <div class="list-item">
        <div>
          <div class="item-title">${escapeHtml(deposit.tenantName)} <span class="badge">${escapeHtml(deposit.room_number || '')}</span></div>
          <div class="item-sub">Expected ${fmtZmw(deposit.expected_amount_ngwee)} · Refundable balance ${fmtZmw(deposit.balance_ngwee)}</div>
          ${transactions.map((transaction) => `
            <div class="item-sub">${escapeHtml(transaction.effectiveAt || '')} · ${escapeHtml(transaction.transactionType)} · ${fmtZmw(transaction.amountNgwee)}${transaction.notes ? ` · ${escapeHtml(transaction.notes)}` : ''}${Number(transaction.taxWithheldZmw || 0) > 0 ? ` · Tax reserve ${fmtZmw(Number(transaction.taxWithheldZmw) * 100)}` : ''}</div>
          `).join('')}
        </div>
      </div>
    `;
  }).join('');
}

function formatTenantStatusPill(t) {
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

function formatRoomStatusPill(r) {
  if (r.roomStatus === 'empty') return '<span class="status-pill status-empty">Empty</span>';
  if (r.roomStatus === 'overdue') return `<span class="status-pill status-overdue">${r.overdueCount} Overdue</span>`;
  if (r.roomStatus === 'partial') return `<span class="status-pill status-partial">${r.partialCount} Partial</span>`;
  if (r.roomStatus === 'upcoming') return '<span class="status-pill status-upcoming">Upcoming</span>';
  return '<span class="status-pill status-paid">All Paid</span>';
}

function renderDashboard() {
  const d = state.dashboard;
  if (!d) return;

  $('dashMonthLabel').textContent = d.month;
  $('dashCollectedTotal').textContent = fmtZmw(d.collectedThisMonth.totalNgwee);
  $('dashCollectedSub').textContent =
    `Rent ${fmtZmw(d.collectedThisMonth.rentNgwee)} · Deposit ${fmtZmw(d.collectedThisMonth.depositNgwee)}`;
  $('dashCollectedMethods').textContent =
    `MTN ${fmtZmw(d.collectedThisMonth.mtnNgwee)} · Airtel ${fmtZmw(d.collectedThisMonth.airtelNgwee)} · Cash ${fmtZmw(d.collectedThisMonth.cashNgwee)}`;

  $('dashOutstandingTotal').textContent = fmtZmw(d.outstanding.totalNgwee);
  $('dashOutstandingSub').textContent =
    `Rent ${fmtZmw(d.outstanding.rentNgwee)} · Deposit ${fmtZmw(d.outstanding.depositNgwee)}`;
  $('dashStatusCounts').textContent =
    `${d.outstanding.overdueCount} overdue · ${d.outstanding.partialCount} partial · ${d.outstanding.paidCount} paid`;
  $('dashTaxReserve').textContent = fmtZmw(d.landlordFinanceThisMonth.zraTaxReserveNgwee);
  $('dashNetCash').textContent = fmtZmw(d.landlordFinanceThisMonth.netSpendableCashNgwee);
  $('dashOperatingExpenses').textContent =
    `Expenses ${fmtZmw(d.landlordFinanceThisMonth.operatingExpensesNgwee)} · Profit before tax ${fmtZmw(d.landlordFinanceThisMonth.operatingProfitBeforeTaxNgwee)}`;

  $('clearRoomFilterBtn').classList.toggle('hidden', state.roomFilterId === null);

  const roomsList = $('dashRoomsList');
  if (!d.rooms || d.rooms.length === 0) {
    roomsList.innerHTML = '<p class="muted">No rooms added yet.</p>';
  } else {
    roomsList.innerHTML = d.rooms
      .map((r) => {
        const roomOwed = r.rentOwedNgwee + r.depositOwedNgwee;
        const selected = state.roomFilterId === r.id ? ' selected' : '';
        const cap = Math.max(1, r.capacity);
        const dots = Array.from({ length: cap }, (_, idx) =>
          `<span class="bed-dot${idx < r.occupiedCount ? ' filled' : ''}"></span>`
        ).join('');
        return `
          <div class="list-item room-row${selected}" data-room-filter="${r.id}">
            <div>
              <div class="item-title">${escapeHtml(r.roomNumber)} ${formatRoomStatusPill(r)}</div>
              <div class="item-sub room-meta">
                <span class="bed-dots" aria-hidden="true">${dots}</span>
                <span>${r.occupiedCount}/${r.capacity} beds · ${fmtZmw(r.monthlyRentNgwee)}/mo</span>
              </div>
            </div>
            <div class="item-right">
              <div class="${roomOwed > 0 ? 'amount-due' : 'amount-ok'}">${roomOwed > 0 ? fmtZmw(roomOwed) : 'Settled'}</div>
              <div class="item-sub">${roomOwed > 0 ? 'Owed' : ''}</div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  const activeRoom = d.rooms.find((r) => r.id === state.roomFilterId);
  $('dashFilterLabel').textContent = activeRoom ? activeRoom.roomNumber : 'All rooms';

  const filtered = (d.tenants || []).filter((t) => {
    if (state.roomFilterId !== null && t.roomId !== state.roomFilterId) return false;
    if (state.statusFilter !== 'all' && t.status !== state.statusFilter) return false;
    return true;
  });

  const tenantsList = $('dashTenantsList');
  if (filtered.length === 0) {
    tenantsList.innerHTML = '<p class="muted">No tenants match this filter.</p>';
  } else {
    tenantsList.innerHTML = filtered
      .map((t) => {
        const totalOwed = t.totalBalanceNgwee;
        const depositNote =
          t.depositBalanceNgwee > 0
            ? ` · Deposit owed: ${fmtZmw(t.depositBalanceNgwee)}`
            : '';
        return `
          <div class="list-item">
            <div>
              <div class="item-title">${escapeHtml(t.fullName)} <span class="badge">${escapeHtml(t.roomNumber || 'No room')}</span></div>
              <div class="item-sub">${formatTenantStatusPill(t)} ${t.phone ? `· <a href="tel:${escapeHtml(t.phone)}">${escapeHtml(t.phone)}</a>` : ''}</div>
              <div class="item-sub">Rent owed: ${fmtZmw(Math.max(0, t.rentBalanceNgwee))}${depositNote}</div>
            </div>
            <div class="item-right">
              <div class="${totalOwed > 0 ? 'amount-due' : 'amount-ok'}">${totalOwed > 0 ? fmtZmw(totalOwed) : 'Settled'}</div>
              <button type="button" class="btn-inline-log" data-quick-log="${t.id}">Log</button>
            </div>
          </div>
        `;
      })
      .join('');
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// --- EVENT LISTENERS ---
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

$('dashMonth').addEventListener('change', () => {
  loadAll().catch((err) => showNotice(err.message, 'error'));
});

$('zraMonth').addEventListener('change', () => {
  loadZraReturn().catch((err) => showNotice(err.message, 'error'));
});

$('zraLoadReturnBtn').addEventListener('click', () => {
  loadZraReturn()
    .then(() => showNotice('ZRA return refreshed'))
    .catch((err) => showNotice(err.message, 'error'));
});

$('zraProfileForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const result = await api('/api/zra/profile', {
      method: 'PUT',
      body: JSON.stringify({
        legalName: $('zraLegalName').value,
        pacraRegNo: $('zraPacraRegNo').value,
        tpin: $('zraTpin').value,
        fiscalizationEnabled: $('zraFiscalizationEnabled').checked,
        fiscalizationMode: $('zraFiscalizationMode').value,
      }),
    });
    const profile = result.profile;
    renderZraProfile({
      legalName: profile.legal_name,
      pacraRegNo: profile.pacra_reg_no,
      tpin: profile.tpin,
      fiscalizationEnabled: profile.zra_fiscalization_enabled,
      fiscalizationMode: profile.zra_smart_invoice_mode,
    });
    try {
      await loadZraReturn();
      showNotice('ZRA landlord profile saved');
    } catch (err) {
      showNotice(`ZRA landlord profile saved. Return refresh failed: ${err.message}`, 'warning');
    }
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('clearRoomFilterBtn').addEventListener('click', () => {
  state.roomFilterId = null;
  renderDashboard();
});

document.querySelectorAll('.filter-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.statusFilter = btn.dataset.statusFilter;
    document.querySelectorAll('.filter-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    renderDashboard();
  });
});

$('dashRoomsList').addEventListener('click', (e) => {
  const row = e.target.closest('[data-room-filter]');
  if (!row) return;
  const roomId = Number(row.dataset.roomFilter);
  state.roomFilterId = state.roomFilterId === roomId ? null : roomId;
  renderDashboard();
});

$('dashTenantsList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-quick-log]');
  if (!btn) return;
  const tenantId = btn.dataset.quickLog;
  const tenant = (state.dashboard?.tenants || []).find((t) => t.id === tenantId);
  switchTab('payTab');
  $('payTenant').value = tenantId;
  updateSelectedTenantBalance();
  if (tenant) {
    if (tenant.rentBalanceNgwee <= 0 && tenant.depositBalanceNgwee > 0) {
      $('payCategory').value = 'deposit';
      $('payAmount').value = (tenant.depositBalanceNgwee / 100).toFixed(2);
    } else if (tenant.rentBalanceNgwee > 0) {
      $('payCategory').value = 'rent';
      $('payAmount').value = (tenant.rentBalanceNgwee / 100).toFixed(2);
    }
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('loginError').classList.add('hidden');
  try {
    await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password: $('loginPassword').value }),
    });
    $('loginPassword').value = '';
    await showApp();
  } catch (err) {
    $('loginError').textContent = err.message;
    $('loginError').classList.remove('hidden');
  }
});

$('logoutBtn').addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST' });
    showLogin();
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('payTenant').addEventListener('change', updateSelectedTenantBalance);

$('payMethod').addEventListener('change', () => {
  const method = $('payMethod').value;
  $('refHint').textContent = method === 'cash' ? '(optional for cash)' : '(required for MoMo)';
});

$('paymentForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submitButton = $('paymentForm').querySelector('[type="submit"]');
  if (submitButton.disabled) return;
  submitButton.disabled = true;
  try {
    const res = await api('/api/payments', {
      method: 'POST',
      body: JSON.stringify({
        tenantId: $('payTenant').value,
        category: $('payCategory').value,
        amountZmw: Number($('payAmount').value),
        method: $('payMethod').value,
        paidAt: $('payDate').value,
        reference: $('payReference').value,
        notes: $('payNotes').value,
      }),
    });
    $('payAmount').value = '';
    $('payReference').value = '';
    $('payNotes').value = '';
    const banner = $('lastReceiptBanner');
    banner.innerHTML = `
      <span>Saved <strong>${escapeHtml(res.payment.receipt_number)}</strong></span>
      <button type="button" class="btn-small" data-open-receipt="${res.payment.id}">View / Send Receipt</button>
    `;
    banner.classList.remove('hidden');
    const reserveMessage = res.payment.category === 'rent'
      ? ` ZRA reserve ${fmtZmw(res.payment.taxWithheldNgwee)}.`
      : '';
    try {
      await loadAll();
      showNotice(`Payment saved. Receipt ${res.payment.receipt_number}.${reserveMessage}`);
    } catch (err) {
      showNotice(
        `Payment saved. Receipt ${res.payment.receipt_number}.${reserveMessage} Could not refresh the dashboard: ${err.message}`,
        'error'
      );
    }
  } catch (err) {
    showNotice(err.message, 'error');
  } finally {
    submitButton.disabled = false;
  }
});

$('expenseForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/expenses', {
      method: 'POST',
      body: JSON.stringify({
        expenseDate: $('expenseDate').value,
        category: $('expenseCategory').value,
        amountZmw: Number($('expenseAmount').value),
        notes: $('expenseNotes').value,
      }),
    });
    $('expenseForm').reset();
    $('expenseDate').value = todayIso();
    await refreshAfterMutation('Expense recorded.');
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('depositAdjustmentForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api(`/api/deposits/${$('depositTenant').value}/adjustments`, {
      method: 'POST',
      body: JSON.stringify({
        transactionType: $('depositAdjustmentType').value,
        amountZmw: Number($('depositAdjustmentAmount').value),
        effectiveDate: $('depositAdjustmentDate').value,
        notes: $('depositAdjustmentNotes').value,
      }),
    });
    $('depositAdjustmentForm').reset();
    $('depositAdjustmentDate').value = todayIso();
    await refreshAfterMutation('Deposit ledger adjustment recorded.');
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('toggleRoomForm').addEventListener('click', () => {
  $('roomForm').classList.toggle('hidden');
});

$('toggleTenantForm').addEventListener('click', () => {
  $('tenantForm').classList.toggle('hidden');
});

$('tenantRoom').addEventListener('change', syncDefaultDeposit);

$('roomForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({
        roomNumber: $('roomNumber').value,
        capacity: Number($('roomCapacity').value),
        monthlyRentZmw: Number($('roomRent').value),
        defaultDepositZmw: Number($('roomDeposit').value || 0),
      }),
    });
    $('roomForm').reset();
    $('roomCapacity').value = '4';
    $('roomForm').classList.add('hidden');
    await refreshAfterMutation('Room added');
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('tenantForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await api('/api/tenants', {
      method: 'POST',
      body: JSON.stringify({
        roomId: Number($('tenantRoom').value),
        fullName: $('tenantName').value,
        phone: $('tenantPhone').value,
        moveInDate: $('tenantMoveIn').value,
        dueDay: Number($('tenantDueDay').value),
        chargeDepositZmw: Number($('tenantDeposit').value || 0),
        chargeFirstMonthRent: $('tenantChargeMonth').checked,
      }),
    });
    $('tenantForm').reset();
    $('tenantDueDay').value = '8';
    $('tenantMoveIn').value = todayIso();
    $('tenantChargeMonth').checked = true;
    $('tenantForm').classList.add('hidden');
    await refreshAfterMutation(`Tenant added. Portal PIN: ${res.generatedPin} (save/share with tenant)`);
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('tenantsList').addEventListener('click', async (e) => {
  const pinBtn = e.target.closest('[data-reset-pin]');
  if (pinBtn) {
    const id = pinBtn.dataset.resetPin;
    const name = pinBtn.dataset.tenantName;
    try {
      const res = await api(`/api/tenants/${id}/pin`, { method: 'POST', body: '{}' });
      alert(`New Tenant Portal PIN for ${name}:\n\n${res.pin}\n\nShare this 6-digit PIN with them along with their phone number.`);
      await refreshAfterMutation(`New PIN generated for ${name}.`);
    } catch (err) {
      showNotice(err.message, 'error');
    }
    return;
  }

  const btn = e.target.closest('[data-delete-tenant]');
  if (!btn) return;
  const id = btn.dataset.deleteTenant;
  const name = btn.dataset.tenantName;
  const confirmed = confirm(
    `Remove ${name}?\n\nTheir name and phone number will be permanently erased, while past payment amounts stay in your totals.`
  );
  if (!confirmed) return;
  try {
    await api(`/api/tenants/${id}`, { method: 'DELETE' });
    await refreshAfterMutation('Tenant personal data erased and bed freed');
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('tenantSuggestionsList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-review-suggestion]');
  if (!btn) return;
  btn.disabled = true;
  try {
    await api(`/api/suggestions/${encodeURIComponent(btn.dataset.reviewSuggestion)}/review`, {
      method: 'POST',
    });
    const suggestionId = btn.dataset.reviewSuggestion;
    state.suggestions = state.suggestions.map((suggestion) =>
      suggestion.id === suggestionId
        ? { ...suggestion, status: 'reviewed' }
        : suggestion
    );
    renderTenantSuggestions();
    showNotice('Suggestion marked as reviewed');
    try {
      await loadTenantSuggestions();
    } catch (err) {
      showNotice(`Suggestion marked as reviewed. Refresh failed: ${err.message}`, 'warning');
    }
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('refreshSuggestionsBtn').addEventListener('click', async () => {
  try {
    await loadTenantSuggestions();
    showNotice('Suggestions refreshed');
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('generateForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await api('/api/charges/generate', {
      method: 'POST',
      body: JSON.stringify({ month: $('generateMonth').value }),
    });
    await refreshAfterMutation(`Generated ${res.createdCount} rent charge(s) for ${res.month}`);
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('refreshPaymentsBtn').addEventListener('click', async () => {
  try {
    await loadAll();
    showNotice('Payments refreshed');
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

function methodLabel(m) {
  if (m === 'mtn') return 'MTN MoMo';
  if (m === 'airtel') return 'Airtel Money';
  if (m === 'cash') return 'Cash';
  return String(m || '').toUpperCase();
}

function buildReceiptText(r) {
  const isConfirmed = r.status === 'confirmed';
  const lines = [
    `${r.houseName} - ${isConfirmed ? 'PAYMENT RECEIPT' : 'PAYMENT RECORD'}`,
    `Receipt No: ${r.receiptNumber}`,
    `Status: ${r.status}`,
    `Date: ${r.paidDate}`,
    `Tenant: ${r.tenantName}${r.roomNumber ? ` (${r.roomNumber})` : ''}`,
    `For: ${r.category === 'deposit' ? 'Security Deposit' : 'Monthly Rent'}`,
    `${isConfirmed ? 'Amount Paid' : 'Recorded Amount'}: ${fmtZmw(r.amountNgwee)}`,
    `Method: ${methodLabel(r.method)}`,
  ];
  if (r.reference) lines.push(`Reference: ${r.reference}`);
  if (r.notes) lines.push(`Notes: ${r.notes}`);
  lines.push(`Rent Balance: ${r.rentBalanceNgwee <= 0 ? 'Settled (K0.00)' : fmtZmw(r.rentBalanceNgwee)}`);
  if (r.depositBalanceNgwee > 0) {
    lines.push(`Deposit Balance: ${fmtZmw(r.depositBalanceNgwee)}`);
  }
  if (r.fiscalization) {
    lines.push(`Fiscal Invoice Number: ${r.fiscalization.fiscalInvoiceNumber}`);
    lines.push(`SDC ID: ${r.fiscalization.sdcId}`);
    lines.push(`VSDC Timestamp: ${r.fiscalization.vsdcTimestamp}`);
    lines.push(`Fiscal Signature: ${r.fiscalization.fiscalSignature}`);
    lines.push(`ZRA QR URL: ${r.fiscalization.zraQrUrl}`);
  }
  lines.push('Thank you.');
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

async function openReceipt(paymentId) {
  try {
    const res = await api(`/api/payments/${paymentId}/receipt`);
    const r = res.receipt;
    const isConfirmed = r.status === 'confirmed';
    state.activeReceipt = r;

    $('receiptCard').innerHTML = `
      <div class="receipt-head">
        <img src="/logo.svg" alt="" class="receipt-logo" width="32" height="32" />
        <h3 id="receiptTitle">${escapeHtml(r.houseName)}</h3>
        <div class="receipt-no">${isConfirmed ? 'Receipt' : 'Payment Record'} #${escapeHtml(r.receiptNumber)}</div>
      </div>
      <div class="receipt-rows">
        <div class="receipt-row"><span>Status</span><span>${escapeHtml(r.status)}</span></div>
        <div class="receipt-row"><span>Date</span><span>${escapeHtml(r.paidDate)}</span></div>
        <div class="receipt-row"><span>Received From</span><span>${escapeHtml(r.tenantName)}</span></div>
        <div class="receipt-row"><span>Room</span><span>${escapeHtml(r.roomNumber || '—')}</span></div>
        <div class="receipt-row"><span>Payment For</span><span>${r.category === 'deposit' ? 'Security Deposit' : 'Monthly Rent'}</span></div>
        <div class="receipt-row"><span>Method</span><span>${escapeHtml(methodLabel(r.method))}</span></div>
        ${r.reference ? `<div class="receipt-row"><span>Reference</span><span>${escapeHtml(r.reference)}</span></div>` : ''}
        ${r.notes ? `<div class="receipt-row"><span>Notes</span><span>${escapeHtml(r.notes)}</span></div>` : ''}
      </div>
      <div class="receipt-total">
        <span>${isConfirmed ? 'Amount Paid' : 'Recorded Amount'}</span>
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

    const waBtn = $('receiptWhatsappBtn');
    const text = buildReceiptText(r);
    if (isConfirmed && r.tenantPhone) {
      const digits = r.tenantPhone.replace(/\D/g, '');
      waBtn.href = `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
      waBtn.classList.remove('hidden');
    } else {
      waBtn.href = '#';
      waBtn.classList.add('hidden');
    }

    const fiscalizeBtn = $('receiptFiscalizeBtn');
    const canFiscalize = state.zraProfile?.fiscalizationEnabled &&
      r.category === 'rent' && r.status === 'confirmed' && !r.fiscalization;
    fiscalizeBtn.classList.toggle('hidden', !canFiscalize);
    $('receiptModal').classList.remove('hidden');
  } catch (err) {
    showNotice(err.message, 'error');
  }
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-open-receipt]');
  if (btn) {
    openReceipt(btn.dataset.openReceipt);
  }

  const reverseBtn = e.target.closest('[data-reverse-payment]');
  if (reverseBtn) {
    const paymentId = reverseBtn.dataset.reversePayment;
    if (!window.confirm('Reverse this payment? The receipt will remain in the audit history and tax totals will be recalculated.')) return;
    api(`/api/payments/${paymentId}/reverse`, { method: 'POST' })
      .then(() => refreshAfterMutation('Payment reversed. Tax totals have been recalculated.'))
      .catch((err) => showNotice(err.message, 'error'));
  }

  const issueInvoiceBtn = e.target.closest('[data-issue-invoice]');
  if (issueInvoiceBtn) {
    api(`/api/invoices/${issueInvoiceBtn.dataset.issueInvoice}/issue`, { method: 'POST' })
      .then(() => refreshAfterMutation('Invoice issued with a sequential invoice number.'))
      .catch((err) => showNotice(err.message, 'error'));
  }

  const fiscalizeInvoiceBtn = e.target.closest('[data-fiscalize-invoice]');
  if (fiscalizeInvoiceBtn) {
    api(`/api/invoices/${fiscalizeInvoiceBtn.dataset.fiscalizeInvoice}/fiscalize`, { method: 'POST' })
      .then((response) => refreshAfterMutation(response.result.mode === 'mock'
          ? 'Mock mode does not issue fiscal codes or QR codes.'
          : 'Invoice fiscalized by the configured provider.'))
      .catch((err) => showNotice(err.message, 'error'));
  }

  const issueCreditNoteBtn = e.target.closest('[data-issue-credit-note]');
  if (issueCreditNoteBtn) {
    api(`/api/credit-notes/${issueCreditNoteBtn.dataset.issueCreditNote}/issue`, { method: 'POST' })
      .then(() => refreshAfterMutation('Credit note issued and linked to its invoice.'))
      .catch((err) => showNotice(err.message, 'error'));
  }
});

$('receiptFiscalizeBtn').addEventListener('click', async () => {
  if (!state.activeReceipt) return;
  const paymentId = state.activeReceipt.id;
  try {
    const response = await api(`/api/payments/${paymentId}/fiscalize`, { method: 'POST' });
    if (response.result.mode === 'mock') {
      showNotice('Mock mode does not issue fiscal codes or QR codes.');
      return;
    }
    await refreshAfterMutation('Receipt fiscalized by the configured provider.');
    await openReceipt(paymentId);
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('receiptCloseBtn').addEventListener('click', () => {
  $('receiptModal').classList.add('hidden');
});

$('receiptModal').addEventListener('click', (e) => {
  if (e.target === $('receiptModal')) {
    $('receiptModal').classList.add('hidden');
  }
});

$('receiptPrintBtn').addEventListener('click', () => {
  window.print();
});

$('receiptShareBtn').addEventListener('click', async () => {
  if (!state.activeReceipt) return;
  const text = buildReceiptText(state.activeReceipt);
  if (navigator.share) {
    try {
      await navigator.share({
        title: `Receipt ${state.activeReceipt.receiptNumber}`,
        text,
      });
      return;
    } catch {
      // Fall through to clipboard if user cancels or share fails
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    showNotice('Receipt copied to clipboard');
  } catch {
    showNotice('Could not copy automatically — use Print / PDF or WhatsApp', 'error');
  }
});

function offsetLabelForKey(key) {
  if (key === 'before_due') return 'Days before due date:';
  if (key === 'overdue') return 'Start after X days overdue:';
  return null;
}

function renderSmsSection() {
  $('smsModeBadge').textContent = state.smsMode;
  const tplList = $('smsTemplatesList');
  if (state.smsTemplates.length === 0) {
    tplList.innerHTML = '<p class="muted">No templates found.</p>';
  } else {
    tplList.innerHTML = state.smsTemplates
      .map((t) => {
        const offsetLbl = offsetLabelForKey(t.key);
        return `
          <div class="sms-tpl-card" data-tpl-key="${escapeHtml(t.key)}">
            <div class="sms-tpl-head">
              <strong>${escapeHtml(t.label)}</strong>
              <label class="checkbox-label" style="padding-top: 0;">
                <input type="checkbox" class="tpl-enabled" ${t.is_enabled ? 'checked' : ''} />
                <span>Enabled</span>
              </label>
            </div>
            <textarea class="tpl-body">${escapeHtml(t.body_template)}</textarea>
            <div class="sms-tpl-controls">
              ${
                offsetLbl
                  ? `<label style="flex-direction: row; align-items: center; gap: 6px; font-weight: 500;">
                      <span>${offsetLbl}</span>
                      <input type="number" min="0" max="30" class="sms-offset-input tpl-offset" value="${t.days_offset}" />
                    </label>`
                  : `<span class="item-sub">${t.key === 'on_due' ? 'Sends on due date' : 'Sends immediately when payment is logged'}</span><input type="hidden" class="tpl-offset" value="${t.days_offset}" />`
              }
              <button type="button" class="btn-small" data-save-tpl="${escapeHtml(t.key)}">Save</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  const logsList = $('smsLogsList');
  if (state.smsLogs.length === 0) {
    logsList.innerHTML = '<p class="muted">No SMS sent or logged yet.</p>';
  } else {
    logsList.innerHTML = state.smsLogs
      .map((l) => {
        const statusCls =
          l.status === 'sent'
            ? 'status-paid'
            : l.status === 'failed'
              ? 'status-overdue'
              : 'status-upcoming';
        const timeStr = (l.sentAt || '').replace('T', ' ').slice(0, 16);
        return `
          <div class="list-item">
            <div>
              <div class="item-title">
                ${escapeHtml(l.tenantName)}
                <span class="badge">${escapeHtml(l.templateKey)}</span>
                <span class="status-pill ${statusCls}">${escapeHtml(l.status)}</span>
              </div>
              <div class="item-sub">${escapeHtml(l.message)}</div>
              ${l.errorText ? `<div class="item-sub" style="color: var(--danger);">${escapeHtml(l.errorText)}</div>` : ''}
            </div>
            <div class="item-right">
              <div class="item-sub">${escapeHtml(timeStr)}</div>
              <div class="item-sub">${escapeHtml(l.recipientRole)}</div>
            </div>
          </div>
        `;
      })
      .join('');
  }
}

$('smsTemplatesList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-save-tpl]');
  if (!btn) return;
  const key = btn.dataset.saveTpl;
  const card = btn.closest('[data-tpl-key]');
  const bodyTemplate = card.querySelector('.tpl-body').value;
  const daysOffset = Number(card.querySelector('.tpl-offset').value || 0);
  const isEnabled = card.querySelector('.tpl-enabled').checked;

  try {
    await api(`/api/sms/templates/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify({ bodyTemplate, daysOffset, isEnabled }),
    });
    await loadSmsData();
    showNotice('SMS template saved');
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('runRemindersBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/sms/run-reminders', { method: 'POST' });
    const s = res.summary;
    const box = $('smsRunSummary');
    box.textContent = `Checked ${s.today} (${s.mode} mode): ${s.sentOrMocked} sent/logged, ${s.skippedAlreadySent} already sent today, ${s.failed} failed.`;
    box.classList.remove('hidden');
    await loadSmsData();
    showNotice(`Reminder check done (${s.sentOrMocked} sent/logged)`);
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

$('refreshSmsBtn').addEventListener('click', async () => {
  try {
    await loadSmsData();
    showNotice('SMS logs refreshed');
  } catch (err) {
    showNotice(err.message, 'error');
  }
});

// Boot
(async function init() {
  try {
    const me = await api('/api/auth/me');
    if (me.authenticated) {
      await showApp();
    } else {
      showLogin();
    }
  } catch {
    showLogin();
  }
})();
