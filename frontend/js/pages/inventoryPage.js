import { api } from '../api.js';
import {
  escapeHtml,
  formatDateTimeShort,
  icon,
  renderEmptyState,
  renderErrorState,
} from '../utils.js';

export const inventoryPage = {
  async render() {
    return `
      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('package', 19)} Medicine Inventory</h2>
          <p class="section-subtitle">Track on-hand quantities, atomic refills, adjustments, and dose deduction history.</p>
        </div>
      </div>

      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-header">
            <span class="stat-label">Tracked Medicines</span>
            <div class="stat-icon tone-info">${icon('package', 16)}</div>
          </div>
          <div class="stat-value" id="inv-stat-total">—</div>
          <div class="stat-footer">Active inventory records</div>
        </div>
        <div class="stat-card">
          <div class="stat-header">
            <span class="stat-label">Low Stock</span>
            <div class="stat-icon tone-warning">${icon('alert', 16)}</div>
          </div>
          <div class="stat-value" id="inv-stat-low">—</div>
          <div class="stat-footer">At or below threshold</div>
        </div>
        <div class="stat-card">
          <div class="stat-header">
            <span class="stat-label">Out of Stock</span>
            <div class="stat-icon tone-danger">${icon('alert', 16)}</div>
          </div>
          <div class="stat-value" id="inv-stat-out">—</div>
          <div class="stat-footer">Needs refill</div>
        </div>
      </div>

      <div class="surface-card" style="margin-bottom:22px;">
        <div class="surface-card-header">
          <h3 class="surface-card-title">Current Stock Levels</h3>
        </div>
        <div class="table-responsive">
          <table class="data-table">
            <thead>
              <tr>
                <th>Medicine</th>
                <th>Dosage &amp; Form</th>
                <th>Available</th>
                <th>Daily Use</th>
                <th>Supply Est.</th>
                <th>Threshold</th>
                <th style="text-align:right;">Actions</th>
              </tr>
            </thead>
            <tbody id="inventory-table-body">
              <tr><td colspan="7" style="text-align:center; padding:28px; color:var(--text-muted);">Loading inventory...</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <div class="surface-card">
        <div class="surface-card-header">
          <h3 class="surface-card-title">Recent Stock Transactions</h3>
        </div>
        <div class="table-responsive">
          <table class="data-table">
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Medicine</th>
                <th>Type</th>
                <th>Change</th>
                <th>Balance After</th>
                <th>Reference</th>
              </tr>
            </thead>
            <tbody id="transactions-table-body">
              <tr><td colspan="6" style="text-align:center; padding:28px; color:var(--text-muted);">Loading transactions...</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <div class="modal-backdrop" id="stock-modal" role="dialog" aria-modal="true" aria-labelledby="stock-modal-title">
        <div class="modal-content" style="max-width:460px;">
          <div class="modal-header">
            <h3 id="stock-modal-title">Refill Stock</h3>
            <button type="button" class="btn-icon" id="btn-close-stock-modal" aria-label="Close">${icon('x', 16)}</button>
          </div>
          <form id="stock-form">
            <div class="modal-body">
              <input type="hidden" id="stock-med-id" />
              <input type="hidden" id="stock-mode" value="refill" />
              <div class="form-group">
                <label class="form-label" for="stock-med-name">Medicine</label>
                <input type="text" id="stock-med-name" class="form-control" readonly />
              </div>
              <div class="form-group">
                <label class="form-label" id="stock-qty-label" for="stock-qty">Quantity to Add *</label>
                <input type="number" id="stock-qty" class="form-control" step="1" required />
                <span class="form-hint" id="stock-qty-hint">Enter a positive number of units purchased.</span>
              </div>
              <div class="form-group">
                <label class="form-label" for="stock-threshold">Low-Stock Threshold (Optional)</label>
                <input type="number" id="stock-threshold" class="form-control" min="0" placeholder="Leave unchanged" />
              </div>
              <div class="form-group" style="margin-bottom:0;">
                <label class="form-label" for="stock-note">Reference Note</label>
                <input type="text" id="stock-note" class="form-control" placeholder="e.g. Pharmacy refill receipt #104" />
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" id="btn-cancel-stock">Cancel</button>
              <button type="submit" class="btn btn-primary" id="btn-submit-stock">Save Stock Update</button>
            </div>
          </form>
        </div>
      </div>
    `;
  },

  async init() {
    const modal = document.getElementById('stock-modal');
    const closeModal = () => modal?.classList.remove('active');
    document.getElementById('btn-close-stock-modal')?.addEventListener('click', closeModal);
    document.getElementById('btn-cancel-stock')?.addEventListener('click', closeModal);
    modal?.addEventListener('click', e => {
      if (e.target === modal) closeModal();
    });

    document.getElementById('stock-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const submitBtn = document.getElementById('btn-submit-stock');
      const mode = document.getElementById('stock-mode').value;
      const medicineId = document.getElementById('stock-med-id').value;
      const qty = Number(document.getElementById('stock-qty').value);
      const note = document.getElementById('stock-note').value.trim();
      const rawThreshold = document.getElementById('stock-threshold').value;
      const patientId = api.getActivePatientId();

      if (submitBtn) submitBtn.disabled = true;
      try {
        if (mode === 'refill') {
          await api.post('/inventory/refill', {
            patientId,
            medicineId,
            quantity: qty,
            note,
            newThreshold: rawThreshold !== '' ? Number(rawThreshold) : undefined,
          });
          window.app.showToast('Stock refilled.', 'success');
        } else {
          await api.post('/inventory/adjust', {
            patientId,
            medicineId,
            quantityChange: qty,
            note,
            newThreshold: rawThreshold !== '' ? Number(rawThreshold) : undefined,
          });
          window.app.showToast('Stock adjusted.', 'success');
        }
        closeModal();
        await this.loadInventory();
      } catch (err) {
        window.app.showToast(err.message, 'error');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    await this.loadInventory();
  },

  async loadInventory() {
    const tableBody = document.getElementById('inventory-table-body');
    const txBody = document.getElementById('transactions-table-body');
    const patientId = api.getActivePatientId();
    if (!tableBody || !txBody) return;

    if (!patientId) {
      document.getElementById('inv-stat-total').textContent = '0';
      document.getElementById('inv-stat-low').textContent = '0';
      document.getElementById('inv-stat-out').textContent = '0';
      tableBody.innerHTML = `<tr><td colspan="7">${renderEmptyState({ iconName: 'users', title: 'No Patient Selected', description: 'Select a patient account to manage inventory.', actionsHtml: '<a href="#patients" class="btn btn-primary btn-sm">Open Patients</a>' })}</td></tr>`;
      txBody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding:24px; color:var(--text-muted);">No patient selected.</td></tr>`;
      return;
    }

    try {
      const res = await api.get('/inventory', { patientId });
      const { summary, inventory, recentTransactions } = res;

      document.getElementById('inv-stat-total').textContent = summary.totalMedicines;
      document.getElementById('inv-stat-low').textContent = summary.lowStockCount;
      document.getElementById('inv-stat-out').textContent = summary.outOfStockCount;

      if (!inventory || inventory.length === 0) {
        tableBody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:28px; color:var(--text-muted);">No inventory records yet. Add a medicine to begin tracking stock.</td></tr>`;
      } else {
        tableBody.innerHTML = inventory.map(item => {
          const med = item.medicines || {};
          const dailyStr = item.dailyConsumption !== null && item.dailyConsumption !== undefined
            ? `${Number(item.dailyConsumption).toFixed(1)} / day`
            : 'No schedule';
          let badgeHtml;
          if (item.isOutOfStock) {
            badgeHtml = '<span class="stock-tag-low">Out of stock</span>';
          } else if (item.estimatedRemainingDays === null || item.estimatedRemainingDays === undefined) {
            badgeHtml = '<span class="meta-chip">N/A</span>';
          } else if (item.isLowStock) {
            badgeHtml = `<span class="stock-tag-low">~${item.estimatedRemainingDays}d left</span>`;
          } else {
            badgeHtml = `<span class="stock-tag-good">~${item.estimatedRemainingDays}d left</span>`;
          }

          return `
            <tr>
              <td>
                <a href="#medicine/${escapeHtml(item.medicine_id)}" style="font-weight:700;">${escapeHtml(med.name || 'Medicine')}</a>
                ${med.brand_name ? `<div style="font-size:12px; color:var(--text-muted);">${escapeHtml(med.brand_name)}</div>` : ''}
              </td>
              <td>${escapeHtml(med.prescribed_dosage || '')} • ${escapeHtml(med.medicine_type || 'unit')}</td>
              <td style="font-variant-numeric:tabular-nums;">
                <strong style="color:${item.isLowStock ? 'var(--status-overdue-text)' : 'var(--text-primary)'};">${escapeHtml(item.current_stock)}</strong>
                <span style="font-size:12px; color:var(--text-muted);"> ${escapeHtml(item.unit_name)}</span>
              </td>
              <td>${escapeHtml(dailyStr)}</td>
              <td>${badgeHtml}</td>
              <td>${escapeHtml(item.low_stock_threshold)} ${escapeHtml(item.unit_name)}</td>
              <td style="text-align:right; white-space:nowrap;">
                <button type="button" class="btn btn-primary btn-sm btn-open-stock" data-mode="refill" data-id="${escapeHtml(item.medicine_id)}" data-name="${escapeHtml(med.name || 'Medicine')}" data-thresh="${escapeHtml(item.low_stock_threshold)}">Refill</button>
                <button type="button" class="btn btn-outline btn-sm btn-open-stock" data-mode="adjust" data-id="${escapeHtml(item.medicine_id)}" data-name="${escapeHtml(med.name || 'Medicine')}" data-thresh="${escapeHtml(item.low_stock_threshold)}">Adjust</button>
              </td>
            </tr>
          `;
        }).join('');

        tableBody.querySelectorAll('.btn-open-stock').forEach(btn => {
          btn.addEventListener('click', e => {
            const mode = e.currentTarget.getAttribute('data-mode');
            document.getElementById('stock-mode').value = mode;
            document.getElementById('stock-med-id').value = e.currentTarget.getAttribute('data-id');
            document.getElementById('stock-med-name').value = e.currentTarget.getAttribute('data-name');
            document.getElementById('stock-threshold').value = e.currentTarget.getAttribute('data-thresh');
            document.getElementById('stock-note').value = '';
            document.getElementById('stock-qty').value = mode === 'refill' ? '30' : '0';
            document.getElementById('stock-modal-title').textContent = mode === 'refill' ? 'Refill Stock' : 'Adjust Stock Balance';
            document.getElementById('stock-qty-label').textContent = mode === 'refill' ? 'Quantity to Add *' : 'Quantity Delta (+/-) *';
            document.getElementById('stock-qty-hint').textContent = mode === 'refill'
              ? 'Enter a positive quantity added from a refill.'
              : 'Use a negative number to deduct damaged/lost units, or positive to add.';
            document.getElementById('stock-modal')?.classList.add('active');
          });
        });
      }

      if (!recentTransactions || recentTransactions.length === 0) {
        txBody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding:28px; color:var(--text-muted);">No stock transactions recorded yet.</td></tr>`;
      } else {
        txBody.innerHTML = recentTransactions.map(tx => {
          const isNeg = Number(tx.quantity_change) < 0;
          return `
            <tr>
              <td>${escapeHtml(formatDateTimeShort(tx.created_at))}</td>
              <td><strong>${escapeHtml(tx.medicines?.name || 'Medicine')}</strong></td>
              <td><span class="meta-chip">${escapeHtml(String(tx.transaction_type || '').replace(/_/g, ' '))}</span></td>
              <td style="font-weight:700; color:${isNeg ? '#dc2626' : '#059669'}; font-variant-numeric:tabular-nums;">${Number(tx.quantity_change) > 0 ? `+${tx.quantity_change}` : tx.quantity_change}</td>
              <td style="font-variant-numeric:tabular-nums;"><strong>${escapeHtml(tx.balance_after)}</strong></td>
              <td style="color:var(--text-secondary);">${escapeHtml(tx.reference_note || '—')}</td>
            </tr>
          `;
        }).join('');
      }
    } catch (err) {
      tableBody.innerHTML = `<tr><td colspan="7">${renderErrorState({ title: 'Unable to load inventory', message: err.message, retryId: 'btn-retry-inv' })}</td></tr>`;
      document.getElementById('btn-retry-inv')?.addEventListener('click', () => this.loadInventory());
    }
  },
};
