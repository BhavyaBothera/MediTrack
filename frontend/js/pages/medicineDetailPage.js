import { api } from '../api.js';
import {
  escapeHtml,
  formatDateShort,
  formatDateTimeShort,
  formatFoodTiming,
  formatTime12h,
  icon,
  openPromptModal,
  renderErrorState,
} from '../utils.js';

export const medicineDetailPage = {
  medicineId: null,

  async render(medicineId) {
    this.medicineId = medicineId;
    return `
      <div class="section-header">
        <div style="display:flex; align-items:center; gap:12px;">
          <a href="#medicines" class="btn btn-outline btn-sm">${icon('arrowLeft', 14)} Back</a>
          <div>
            <h2 class="section-title" id="med-detail-name">Loading medicine...</h2>
            <p class="section-subtitle" id="med-detail-sub"></p>
          </div>
        </div>
        <div class="section-actions" id="med-detail-actions"></div>
      </div>

      <div id="med-detail-body">
        <div class="skeleton-dose-card skeleton-shimmer" style="height:160px;"></div>
      </div>
    `;
  },

  async init(medicineId) {
    this.medicineId = medicineId;
    await this.loadDetails();
  },

  async loadDetails() {
    const body = document.getElementById('med-detail-body');
    const nameEl = document.getElementById('med-detail-name');
    const subEl = document.getElementById('med-detail-sub');
    const actionsEl = document.getElementById('med-detail-actions');
    if (!body || !this.medicineId) return;

    try {
      const res = await api.get(`/medicines/${this.medicineId}`);
      const m = res.medicine;
      const inv = Array.isArray(m.medicine_inventory) ? (m.medicine_inventory[0] || {}) : (m.medicine_inventory || {});
      const schedules = (m.medication_schedules || []).filter(s => s.is_active !== false);

      if (nameEl) nameEl.textContent = m.name;
      if (subEl) subEl.textContent = [m.brand_name, m.prescribed_dosage, m.medicine_type].filter(Boolean).join(' • ');

      if (actionsEl) {
        actionsEl.innerHTML = m.status !== 'discontinued'
          ? `
            <button type="button" id="btn-detail-edit" class="btn btn-outline btn-sm">${icon('edit', 14)} Edit</button>
            <a href="#inventory" class="btn btn-secondary btn-sm">${icon('package', 14)} Adjust Stock</a>
            <button type="button" id="btn-detail-discontinue" class="btn btn-danger btn-sm">Discontinue</button>
          `
          : `<span class="status-badge status-discontinued">Discontinued</span>`;
      }

      const historyRes = await api.get('/doses/history', {
        patientId: m.patient_id,
        medicineId: m.id,
        limit: 20,
      }).catch(() => ({ history: [] }));

      const historyRows = historyRes.history || [];

      body.innerHTML = `
        <div class="stats-grid">
          <div class="stat-card">
            <div class="stat-label">Status</div>
            <div style="margin-top:4px;"><span class="status-badge status-${escapeHtml(m.status)}">${escapeHtml(m.status)}</span></div>
            <div class="stat-footer">Start: ${escapeHtml(formatDateShort(m.start_date))}${m.end_date ? ` • End: ${escapeHtml(formatDateShort(m.end_date))}` : ''}</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">On-Hand Stock</div>
            <div class="stat-value">${escapeHtml(inv.current_stock ?? 0)}</div>
            <div class="stat-footer">${escapeHtml(inv.unit_name || 'units')} • Alert at ≤ ${escapeHtml(inv.low_stock_threshold ?? 0)}</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Food Timing</div>
            <div class="stat-value" style="font-size:19px;">${escapeHtml(formatFoodTiming(m.food_timing))}</div>
            <div class="stat-footer">${escapeHtml(m.units_per_intake || 1)} unit(s) per intake</div>
          </div>
        </div>

        <div class="dashboard-two-col">
          <div class="surface-card">
            <div class="surface-card-header">
              <h3 class="surface-card-title">${icon('fileText', 16)} Clinical &amp; Prescriber Details</h3>
            </div>
            <div style="display:grid; gap:10px; font-size:13.5px;">
              <div><strong>Dosage:</strong> ${escapeHtml(m.prescribed_dosage)}</div>
              <div><strong>Prescribing Doctor:</strong> ${escapeHtml(m.doctors?.name || m.prescribing_doctor_name || 'Not recorded')}${m.doctors?.specialization ? ` (${escapeHtml(m.doctors.specialization)})` : ''}</div>
              ${m.doctors?.clinic_hospital || m.doctors?.phone ? `<div style="font-size:12.5px; color:var(--text-muted);">${escapeHtml([m.doctors?.clinic_hospital, m.doctors?.phone].filter(Boolean).join(' • '))}</div>` : ''}
              <div><strong>Prescription Reference:</strong> ${escapeHtml(m.prescription_reference || 'Not recorded')}</div>
              <div><strong>Instructions:</strong> ${escapeHtml(m.additional_instructions || 'No additional instructions recorded')}</div>
              ${m.discontinuation_reason ? `<div style="color:var(--status-missed-text);"><strong>Discontinuation Reason:</strong> ${escapeHtml(m.discontinuation_reason)}</div>` : ''}
            </div>
          </div>

          <div class="surface-card">
            <div class="surface-card-header">
              <h3 class="surface-card-title">${icon('clock', 16)} Active Intake Schedules</h3>
            </div>
            ${schedules.length === 0
              ? '<p style="color:var(--text-muted); font-size:13px;">No active recurring schedules configured.</p>'
              : schedules.map(s => `
                <div class="activity-row">
                  <div>
                    <strong>${escapeHtml(formatTime12h(s.scheduled_time))}</strong>
                    <div style="font-size:12px; color:var(--text-muted);">Grace period: ${escapeHtml(s.grace_period_minutes ?? 30)} min</div>
                  </div>
                  <span class="meta-chip">${escapeHtml(s.dose_quantity)} unit(s)</span>
                </div>
              `).join('')}
          </div>
        </div>

        <div class="surface-card" style="margin-top:20px;">
          <div class="surface-card-header">
            <h3 class="surface-card-title">${icon('calendar', 16)} Recent Dose History</h3>
          </div>
          ${historyRows.length === 0
            ? '<p style="color:var(--text-muted); font-size:13px;">No dose history recorded for this medicine yet.</p>'
            : `
              <div class="table-responsive">
                <table class="data-table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Scheduled</th>
                      <th>Status</th>
                      <th>Confirmed At</th>
                      <th>Notes</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${historyRows.map(d => `
                      <tr>
                        <td>${escapeHtml(d.scheduled_date)}</td>
                        <td>${escapeHtml(formatTime12h(d.scheduled_time))}</td>
                        <td><span class="status-badge status-${escapeHtml(d.status)}">${escapeHtml(d.status)}</span></td>
                        <td>${escapeHtml(d.confirmed_at ? formatDateTimeShort(d.confirmed_at) : '—')}</td>
                        <td>${escapeHtml(d.skip_reason || '—')}</td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
            `}
        </div>
      `;

      document.getElementById('btn-detail-edit')?.addEventListener('click', () => {
        sessionStorage.setItem('meditrack_edit_med', m.id);
        window.location.hash = '#medicines';
      });

      document.getElementById('btn-detail-discontinue')?.addEventListener('click', async () => {
        const resPrompt = await openPromptModal({
          title: 'Discontinue Medicine',
          label: 'Clinical reason',
          placeholder: 'Reason for stopping this medication',
          confirmLabel: 'Discontinue',
          danger: true,
        });
        if (!resPrompt) return;
        try {
          await api.post(`/medicines/${m.id}/discontinue`, { reason: resPrompt.value });
          window.app.showToast('Medicine discontinued safely.', 'success');
          await this.loadDetails();
        } catch (err) {
          window.app.showToast(err.message, 'error');
        }
      });
    } catch (err) {
      body.innerHTML = renderErrorState({
        title: 'Unable to load medicine details',
        message: err.message,
        retryId: 'btn-retry-med-detail',
      });
      document.getElementById('btn-retry-med-detail')?.addEventListener('click', () => this.loadDetails());
    }
  },
};

