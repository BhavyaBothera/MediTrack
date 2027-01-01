import { api } from '../api.js';
import {
  escapeHtml,
  formatDateTimeShort,
  formatFoodTiming,
  formatTimeParts,
  icon,
  openPromptModal,
  renderEmptyState,
  renderErrorState,
} from '../utils.js';

export const dashboardPage = {
  async render() {
    return `
      <div id="caretaker-banner-slot"></div>

      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-header">
            <span class="stat-label">Scheduled Today</span>
            <div class="stat-icon tone-info">${icon('pill', 16)}</div>
          </div>
          <div class="stat-value" id="stat-total"><span class="skeleton-shimmer skeleton-stat-value"></span></div>
          <div class="stat-footer">Today's scheduled doses</div>
        </div>

        <div class="stat-card">
          <div class="stat-header">
            <span class="stat-label">Taken</span>
            <div class="stat-icon tone-success">${icon('checkCircle', 16)}</div>
          </div>
          <div class="stat-value" id="stat-taken"><span class="skeleton-shimmer skeleton-stat-value"></span></div>
          <div class="stat-footer">Explicitly confirmed</div>
        </div>

        <div class="stat-card">
          <div class="stat-header">
            <span class="stat-label">Upcoming</span>
            <div class="stat-icon tone-warning">${icon('clock', 16)}</div>
          </div>
          <div class="stat-value" id="stat-pending"><span class="skeleton-shimmer skeleton-stat-value"></span></div>
          <div class="stat-footer">Awaiting intake time</div>
        </div>

        <div class="stat-card">
          <div class="stat-header">
            <span class="stat-label">Overdue</span>
            <div class="stat-icon tone-danger">${icon('alert', 16)}</div>
          </div>
          <div class="stat-value" id="stat-overdue"><span class="skeleton-shimmer skeleton-stat-value"></span></div>
          <div class="stat-footer">Unconfirmed past grace</div>
        </div>

        <div class="stat-card">
          <div class="stat-header">
            <span class="stat-label">30-Day Adherence</span>
            <div class="stat-icon">${icon('chart', 16)}</div>
          </div>
          <div class="stat-value" id="stat-adherence"><span class="skeleton-shimmer skeleton-stat-value"></span></div>
          <div class="stat-footer" id="stat-adherence-footer">Last 30 days</div>
        </div>
      </div>

      <div id="overdue-alert-slot"></div>

      <div class="surface-card" style="margin-bottom:22px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; gap:10px; flex-wrap:wrap;">
          <span style="font-weight:700; font-size:14px;">Today's Completion Progress</span>
          <span id="progress-text" style="font-weight:600; color:var(--primary-600); font-size:13px; font-variant-numeric:tabular-nums;">Loading...</span>
        </div>
        <div class="progress-container">
          <div class="progress-bar" id="progress-bar-inner" style="width:0%;"></div>
        </div>
      </div>

      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('calendar', 18)} Today's Medication Schedule</h2>
          <p class="section-subtitle">Doses are only marked taken after explicit confirmation.</p>
        </div>
        <div class="section-actions">
          <a href="#schedule" class="btn btn-outline btn-sm">Full Schedule ${icon('arrowRight', 14)}</a>
          <button type="button" id="btn-refresh-dashboard" class="btn btn-secondary btn-sm">${icon('refresh', 14)} Refresh</button>
        </div>
      </div>

      <div class="doses-timeline" id="dashboard-doses-list">
        <div class="skeleton-dose-card skeleton-shimmer"></div>
        <div class="skeleton-dose-card skeleton-shimmer"></div>
      </div>

      <div class="dashboard-two-col">
        <div class="surface-card">
          <div class="surface-card-header">
            <h3 class="surface-card-title">${icon('chart', 16)} 14-Day Adherence Trend</h3>
            <a href="#analytics" class="btn btn-outline btn-sm">Full Analytics</a>
          </div>
          <div class="bar-chart-container" id="dashboard-trend-slot" style="height:150px;">
            <div style="margin:auto; color:var(--text-muted); font-size:13px;">Loading trend...</div>
          </div>
        </div>

        <div class="surface-card">
          <div class="surface-card-header">
            <h3 class="surface-card-title">${icon('activity', 16)} Recent Activity</h3>
            <a href="#calendar" class="btn btn-outline btn-sm">View History</a>
          </div>
          <div id="dashboard-activity-slot" class="activity-list">
            <div style="color:var(--text-muted); font-size:13px;">Loading recent activity...</div>
          </div>
        </div>
      </div>

      <div class="dashboard-bottom-grid">
        <div class="surface-card">
          <div class="surface-card-header">
            <h3 class="surface-card-title">${icon('package', 16)} Low-Stock Alerts</h3>
            <a href="#inventory" class="btn btn-outline btn-sm">Manage Stock</a>
          </div>
          <div id="stock-alerts-slot">
            <div style="color:var(--text-muted); font-size:13px;">Checking stock levels...</div>
          </div>
        </div>

        <div class="surface-card">
          <div class="surface-card-header">
            <h3 class="surface-card-title">${icon('bell', 16)} Delivery Channels</h3>
            <a href="#settings" class="btn btn-outline btn-sm">Configure</a>
          </div>
          <div id="channel-status-slot">
            <div style="color:var(--text-muted); font-size:13px;">Checking channel status...</div>
          </div>
        </div>
      </div>
    `;
  },

  async init() {
    document.getElementById('btn-refresh-dashboard')?.addEventListener('click', () => this.refreshAll());
    await this.refreshAll();
  },

  async refreshAll() {
    const user = api.getUser();
    if (user?.role === 'caretaker') {
      await this.renderCaretakerBanner();
    }

    await Promise.all([
      this.loadDoses(),
      this.loadAnalyticsPreview(),
      this.loadRecentActivity(),
      this.loadStockAlerts(),
      this.loadChannelStatuses(),
    ]);
  },

  async renderCaretakerBanner() {
    const slot = document.getElementById('caretaker-banner-slot');
    if (!slot) return;

    try {
      const res = await api.get('/caretakers/my-patients');
      const patients = res.patients || [];
      let currentActive = api.getActivePatientId();

      if (!currentActive && patients.length > 0) {
        currentActive = patients[0].patient?.id || patients[0].patient_id;
        api.setActivePatientId(currentActive);
      }

      const optionsHtml = patients.map(p => {
        const pt = p.patient || {};
        const selected = pt.id === currentActive ? 'selected' : '';
        return `<option value="${escapeHtml(pt.id)}" ${selected}>${escapeHtml(pt.full_name || 'Patient')} (${escapeHtml(p.relationship_type || 'family')})</option>`;
      }).join('');

      slot.innerHTML = `
        <div class="caretaker-view-banner">
          <div class="banner-text">
            <span class="auth-feature-icon">${icon('shield', 16)}</span>
            <div>
              <div style="font-weight:700;">Caretaker View</div>
              <div style="font-size:12px; color:#cbd5e1;">Showing authorized data for the selected patient.</div>
            </div>
          </div>
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <select id="caretaker-patient-select" class="form-select" style="width:auto; min-width:210px; background:#1e293b; border-color:#334155; color:#f8fafc;">
              ${optionsHtml || '<option value="">No authorized patients linked</option>'}
            </select>
            <a href="#patients" class="btn btn-sm" style="background:#334155; color:#f8fafc;">Manage</a>
          </div>
        </div>
      `;

      document.getElementById('caretaker-patient-select')?.addEventListener('change', e => {
        api.setActivePatientId(e.target.value);
        window.app.showToast('Switched patient context.', 'info');
        this.loadDoses();
        this.loadAnalyticsPreview();
        this.loadRecentActivity();
        this.loadStockAlerts();
      });
    } catch (err) {
      console.error('Caretaker banner error:', err);
    }
  },

  async loadDoses() {
    const listSlot = document.getElementById('dashboard-doses-list');
    const overdueSlot = document.getElementById('overdue-alert-slot');
    const patientId = api.getActivePatientId();

    if (!patientId) {
      ['stat-total', 'stat-taken', 'stat-pending', 'stat-overdue'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = '0';
      });
      const adh = document.getElementById('stat-adherence');
      if (adh) adh.textContent = '—';
      const adhFoot = document.getElementById('stat-adherence-footer');
      if (adhFoot) adhFoot.textContent = 'Select a patient';
      const bar = document.getElementById('progress-bar-inner');
      if (bar) bar.style.width = '0%';
      const prog = document.getElementById('progress-text');
      if (prog) prog.textContent = 'Select a linked patient to view doses';
      if (listSlot) {
        listSlot.innerHTML = renderEmptyState({
          iconName: 'users',
          title: 'No Patient Selected',
          description: 'Link a patient invitation under Patients or Caretakers to view medication schedules.',
          actionsHtml: '<a href="#patients" class="btn btn-primary btn-sm">Open Patients</a>',
        });
      }
      return;
    }

    try {
      const res = await api.get('/doses/today', { patientId });
      const { summary, doses } = res;
      if (!document.getElementById('stat-total')) return;

      document.getElementById('stat-total').textContent = summary.total;
      document.getElementById('stat-taken').textContent = summary.taken;
      document.getElementById('stat-pending').textContent = summary.pending;
      document.getElementById('stat-overdue').textContent = summary.overdue;
      document.getElementById('progress-text').textContent =
        summary.total > 0
          ? `${summary.progress}% (${summary.taken} of ${summary.total} doses confirmed)`
          : 'No doses scheduled today';
      document.getElementById('progress-bar-inner').style.width = `${summary.total > 0 ? summary.progress : 0}%`;

      if (overdueSlot) {
        overdueSlot.innerHTML = summary.overdue > 0
          ? `
            <div class="notice-banner notice-danger" style="align-items:center; justify-content:space-between; flex-wrap:wrap;">
              <div style="display:flex; align-items:center; gap:10px;">
                ${icon('alert', 18)}
                <div>
                  <strong>${summary.overdue} overdue dose(s) require attention.</strong>
                  <div>Confirm if taken or record why a dose was skipped.</div>
                </div>
              </div>
              <a href="#schedule" class="btn btn-danger-solid btn-sm">Review Schedule</a>
            </div>
          `
          : '';
      }

      if (!doses || doses.length === 0) {
        listSlot.innerHTML = renderEmptyState({
          iconName: 'pill',
          title: 'No Medications Scheduled Today',
          description: 'Add a prescribed medication with intake times to begin tracking daily adherence.',
          actionsHtml: `
            <a href="#medicines" class="btn btn-primary btn-sm">${icon('plus', 14)} Add Medicine</a>
            <a href="#prescriptions" class="btn btn-outline btn-sm">${icon('upload', 14)} Upload Prescription</a>
          `,
        });
        return;
      }

      listSlot.innerHTML = doses.map(dose => {
        const med = dose.medicine || {};
        const inv = Array.isArray(med.medicine_inventory) ? med.medicine_inventory[0] : med.medicine_inventory;
        const isOut = inv && Number(inv.current_stock) <= 0;
        const isLow = inv && Number(inv.current_stock) > 0 && Number(inv.current_stock) <= Number(inv.low_stock_threshold);
        const { hm, period } = formatTimeParts(dose.scheduled_time);
        const isTaken = dose.status === 'taken';

        return `
          <div class="dose-card is-${escapeHtml(dose.status)}">
            <div class="dose-left">
              <div class="dose-time-box">
                <span class="dose-time">${escapeHtml(hm)}</span>
                <span class="dose-period">${escapeHtml(period)}</span>
              </div>
              <div class="dose-info">
                <h4>
                  <a href="#medicine/${escapeHtml(med.id || dose.medicine_id)}">${escapeHtml(med.name || 'Medicine')}</a>
                  ${med.brand_name ? `<span class="dose-brand">${escapeHtml(med.brand_name)}</span>` : ''}
                </h4>
                <div class="dose-meta">
                  <span>${escapeHtml(med.prescribed_dosage || '')}</span>
                  <span>•</span>
                  <span>${escapeHtml(dose.dose_quantity || 1)} ${escapeHtml(med.medicine_type || 'unit')}</span>
                  <span class="meta-chip">${escapeHtml(formatFoodTiming(med.food_timing))}</span>
                  ${isOut ? '<span class="meta-chip chip-danger">Out of stock</span>' : ''}
                  ${isLow ? `<span class="meta-chip chip-warning">Low stock: ${escapeHtml(inv.current_stock)}</span>` : ''}
                </div>
              </div>
            </div>

            <div class="dose-right">
              <span class="status-badge status-${escapeHtml(dose.status)}">${escapeHtml(dose.status)}</span>
              ${isTaken ? `
                <div class="taken-confirmation-stamp">
                  <span>${icon('check', 13)} Confirmed</span>
                  <span style="font-size:11px; color:var(--text-muted); font-weight:500;">${escapeHtml(new Date(dose.confirmed_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</span>
                </div>
              ` : `
                <button type="button" class="btn btn-success btn-sm btn-mark-taken" data-id="${escapeHtml(dose.id)}">${icon('check', 14)} Mark Taken</button>
                <button type="button" class="btn btn-outline btn-sm btn-skip-dose" data-id="${escapeHtml(dose.id)}">Skip</button>
              `}
            </div>
          </div>
        `;
      }).join('');

      listSlot.querySelectorAll('.btn-mark-taken').forEach(btn => {
        btn.addEventListener('click', async e => {
          const doseId = e.currentTarget.getAttribute('data-id');
          try {
            await api.post(`/doses/${doseId}/take`, {});
            window.app.showToast('Dose confirmed as taken.', 'success');
            await Promise.all([this.loadDoses(), this.loadStockAlerts(), this.loadRecentActivity()]);
          } catch (err) {
            window.app.showToast(err.message, 'error');
          }
        });
      });

      listSlot.querySelectorAll('.btn-skip-dose').forEach(btn => {
        btn.addEventListener('click', async e => {
          const doseId = e.currentTarget.getAttribute('data-id');
          const resPrompt = await openPromptModal({
            title: 'Skip Scheduled Dose',
            message: 'Record a brief reason for skipping this dose. This stays in your medication history.',
            label: 'Reason',
            placeholder: 'e.g. Advised by doctor to hold today',
            confirmLabel: 'Record Skip',
          });
          if (!resPrompt) return;
          try {
            await api.post(`/doses/${doseId}/skip`, { reason: resPrompt.value });
            window.app.showToast('Dose recorded as skipped.', 'info');
            await Promise.all([this.loadDoses(), this.loadRecentActivity()]);
          } catch (err) {
            window.app.showToast(err.message, 'error');
          }
        });
      });
    } catch (err) {
      if (listSlot) {
        listSlot.innerHTML = renderErrorState({
          title: 'Unable to load today’s schedule',
          message: err.message,
          retryId: 'btn-retry-dashboard-doses',
        });
        document.getElementById('btn-retry-dashboard-doses')?.addEventListener('click', () => this.loadDoses());
      }
    }
  },

  async loadAnalyticsPreview() {
    const adherenceEl = document.getElementById('stat-adherence');
    const footerEl = document.getElementById('stat-adherence-footer');
    const trendSlot = document.getElementById('dashboard-trend-slot');
    const patientId = api.getActivePatientId();
    if (!patientId) {
      if (adherenceEl) adherenceEl.textContent = '—';
      if (trendSlot) trendSlot.innerHTML = `<div style="margin:auto; color:var(--text-muted); font-size:13px;">No patient selected.</div>`;
      return;
    }

    try {
      const res = await api.get('/analytics', { patientId, days: 30 });
      const m = res.metrics;
      if (adherenceEl) {
        adherenceEl.textContent = m.adherencePercentage !== null ? `${m.adherencePercentage}%` : '—';
      }
      if (footerEl) {
        footerEl.textContent = m.hasScheduledData ? `${m.totalTaken} / ${m.totalScheduled} doses (30d)` : 'No scheduled doses yet';
      }

      if (trendSlot) {
        const recent = (m.dailyTrends || []).slice(-14);
        if (recent.length === 0) {
          trendSlot.innerHTML = `<div style="margin:auto; color:var(--text-muted); font-size:13px;">Adherence trend appears once doses are scheduled.</div>`;
        } else {
          trendSlot.innerHTML = recent.map(item => {
            const h = Math.max(6, Math.round((item.percentage / 100) * 112));
            const bg = item.percentage >= 80 ? 'var(--emerald-500)' : item.percentage >= 50 ? '#d97706' : '#e11d48';
            return `
              <div class="bar-group" title="${escapeHtml(item.date)}: ${item.percentage}% (${item.taken}/${item.scheduled})">
                <div class="bar-fill" style="height:${h}px; background:${bg};"></div>
                <span class="bar-label">${escapeHtml(item.date.slice(5))}</span>
              </div>
            `;
          }).join('');
        }
      }
    } catch {
      if (adherenceEl) adherenceEl.textContent = '—';
      if (trendSlot) trendSlot.innerHTML = `<div style="margin:auto; color:var(--text-muted); font-size:13px;">Trend unavailable.</div>`;
    }
  },

  async loadRecentActivity() {
    const slot = document.getElementById('dashboard-activity-slot');
    const patientId = api.getActivePatientId();
    if (!slot) return;
    if (!patientId) {
      slot.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">No activity yet.</div>`;
      return;
    }

    try {
      const res = await api.get('/doses/history', { patientId, limit: 6 });
      const items = res.history || [];
      if (items.length === 0) {
        slot.innerHTML = `<div style="color:var(--text-muted); font-size:13px; padding:12px 0;">No recorded dose activity yet.</div>`;
        return;
      }

      slot.innerHTML = items.map(item => `
        <div class="activity-row">
          <div style="min-width:0;">
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(item.medicines?.name || 'Medicine')}</div>
            <div style="font-size:11.5px; color:var(--text-muted);">
              ${escapeHtml(item.scheduled_date)} at ${escapeHtml((item.scheduled_time || '').slice(0, 5))}
              ${item.confirmed_at ? ` • Confirmed ${escapeHtml(formatDateTimeShort(item.confirmed_at))}` : ''}
            </div>
          </div>
          <span class="status-badge status-${escapeHtml(item.status)}">${escapeHtml(item.status)}</span>
        </div>
      `).join('');
    } catch {
      slot.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">Activity unavailable.</div>`;
    }
  },

  async loadStockAlerts() {
    const slot = document.getElementById('stock-alerts-slot');
    const patientId = api.getActivePatientId();
    if (!slot) return;
    if (!patientId) {
      slot.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">No stock data yet.</div>`;
      return;
    }

    try {
      const res = await api.get('/inventory', { patientId });
      const lowItems = (res.inventory || []).filter(i => i.isLowStock);

      if (lowItems.length === 0) {
        slot.innerHTML = `<div style="display:flex; align-items:center; gap:8px; color:var(--emerald-600); font-size:13px;">${icon('checkCircle', 16)} All tracked medicines are above threshold.</div>`;
        return;
      }

      slot.innerHTML = `<div style="display:flex; flex-direction:column; gap:8px;">${lowItems.map(item => `
        <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 12px; background:var(--bg-surface-alt); border-radius:var(--radius-md); border-left:3px solid ${item.isOutOfStock ? '#dc2626' : '#d97706'};">
          <div>
            <div style="font-weight:600; font-size:13.5px;">${escapeHtml(item.medicines?.name || 'Medicine')}</div>
            <div style="font-size:12px; color:var(--text-muted);">
              ${escapeHtml(item.current_stock)} ${escapeHtml(item.unit_name)} remaining${item.estimatedRemainingDays !== null ? ` (~${item.estimatedRemainingDays}d)` : ''}
            </div>
          </div>
          <a href="#inventory" class="btn btn-secondary btn-sm">Refill</a>
        </div>
      `).join('')}</div>`;
    } catch {
      slot.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">Stock status unavailable.</div>`;
    }
  },

  async loadChannelStatuses() {
    const slot = document.getElementById('channel-status-slot');
    if (!slot) return;
    try {
      const res = await api.get('/notifications/status');
      const channels = res.channels || {};
      slot.innerHTML = `<div class="channels-status-grid">${Object.entries(channels).map(([name, info]) => {
        const isLive = info.mode === 'LIVE';
        return `
          <div style="padding:10px 12px; border:1px solid var(--border-color); border-radius:var(--radius-md); background:var(--bg-surface-alt);">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
              <strong style="font-size:12px; text-transform:uppercase;">${escapeHtml(name)}</strong>
              <span class="meta-chip ${isLive ? 'chip-success' : 'chip-warning'}" style="font-size:10px;">${escapeHtml(info.mode)}</span>
            </div>
            <div style="font-size:11.5px; color:var(--text-muted); margin-top:4px;">${isLive ? 'Provider configured' : 'Simulated fallback'}</div>
          </div>
        `;
      }).join('')}</div>`;
    } catch {
      slot.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">Channel status unavailable.</div>`;
    }
  },
};
