import { api } from '../api.js';
import {
  escapeHtml,
  formatFoodTiming,
  formatTimeParts,
  icon,
  openPromptModal,
  renderEmptyState,
  renderErrorState,
  todayLocalIso,
} from '../utils.js';

export const schedulePage = {
  selectedDate: todayLocalIso(),
  currentFilter: 'all',

  async render() {
    return `
      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('clock', 19)} Daily Medication Schedule</h2>
          <p class="section-subtitle">Confirm intake manually, skip with a recorded reason, or log an audited correction.</p>
        </div>
        <div class="section-actions">
          <input type="date" id="schedule-date-picker" class="form-control" style="width:162px;" value="${escapeHtml(this.selectedDate)}" />
          <button type="button" id="btn-schedule-today" class="btn btn-secondary btn-sm">Today</button>
        </div>
      </div>

      <div class="filter-bar">
        <button type="button" class="filter-pill ${this.currentFilter === 'all' ? 'active' : ''}" data-filter="all">All Doses</button>
        <button type="button" class="filter-pill ${this.currentFilter === 'pending' ? 'active' : ''}" data-filter="pending">Pending</button>
        <button type="button" class="filter-pill ${this.currentFilter === 'taken' ? 'active' : ''}" data-filter="taken">Taken</button>
        <button type="button" class="filter-pill ${this.currentFilter === 'overdue' ? 'active' : ''}" data-filter="overdue">Overdue</button>
        <button type="button" class="filter-pill ${this.currentFilter === 'skipped' ? 'active' : ''}" data-filter="skipped">Skipped</button>
      </div>

      <div class="doses-timeline" id="schedule-doses-list">
        <div class="skeleton-dose-card skeleton-shimmer"></div>
        <div class="skeleton-dose-card skeleton-shimmer"></div>
      </div>
    `;
  },

  async init() {
    const datePicker = document.getElementById('schedule-date-picker');
    datePicker?.addEventListener('change', e => {
      this.selectedDate = e.target.value || todayLocalIso();
      this.loadDoses();
    });

    document.getElementById('btn-schedule-today')?.addEventListener('click', () => {
      this.selectedDate = todayLocalIso();
      if (datePicker) datePicker.value = this.selectedDate;
      this.loadDoses();
    });

    document.querySelectorAll('.filter-pill').forEach(pill => {
      pill.addEventListener('click', e => {
        document.querySelectorAll('.filter-pill').forEach(p => p.classList.remove('active'));
        e.currentTarget.classList.add('active');
        this.currentFilter = e.currentTarget.getAttribute('data-filter');
        this.loadDoses();
      });
    });

    await this.loadDoses();
  },

  async loadDoses() {
    const listSlot = document.getElementById('schedule-doses-list');
    const patientId = api.getActivePatientId();
    if (!listSlot) return;

    if (!patientId) {
      listSlot.innerHTML = renderEmptyState({
        iconName: 'users',
        title: 'No Patient Selected',
        description: 'Select an authorized patient under Patients to inspect their schedule.',
        actionsHtml: '<a href="#patients" class="btn btn-primary btn-sm">Open Patients</a>',
      });
      return;
    }

    try {
      const res = await api.get('/doses/today', { patientId, date: this.selectedDate });
      let doses = res.doses || [];
      if (this.currentFilter !== 'all') {
        doses = doses.filter(d => d.status === this.currentFilter);
      }

      if (doses.length === 0) {
        listSlot.innerHTML = renderEmptyState({
          iconName: 'calendar',
          title: 'No Doses Found',
          description: 'No scheduled doses match the selected date and filter.',
          actionsHtml: '<a href="#medicines" class="btn btn-outline btn-sm">Manage Medicines</a>',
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
                  <span><strong>Dosage:</strong> ${escapeHtml(med.prescribed_dosage || '')}</span>
                  <span>•</span>
                  <span><strong>Qty:</strong> ${escapeHtml(dose.dose_quantity || 1)} ${escapeHtml(med.medicine_type || 'unit')}</span>
                  <span class="meta-chip">${escapeHtml(formatFoodTiming(med.food_timing))}</span>
                  ${isOut ? '<span class="meta-chip chip-danger">Out of stock</span>' : ''}
                  ${isLow ? `<span class="meta-chip chip-warning">Low stock: ${escapeHtml(inv.current_stock)}</span>` : ''}
                  ${dose.caretaker_alert_sent ? '<span class="meta-chip chip-danger">Caretaker alerted</span>' : ''}
                  ${dose.skip_reason ? `<span class="meta-chip">Skipped: ${escapeHtml(dose.skip_reason)}</span>` : ''}
                </div>
                ${med.additional_instructions ? `<div style="font-size:12px; color:var(--text-muted); margin-top:4px;">${escapeHtml(med.additional_instructions)}</div>` : ''}
              </div>
            </div>

            <div class="dose-right">
              <span class="status-badge status-${escapeHtml(dose.status)}">${escapeHtml(dose.status)}</span>
              ${isTaken ? `
                <div class="taken-confirmation-stamp">
                  <span>${icon('check', 13)} Confirmed</span>
                  <span style="font-size:11px; color:var(--text-muted); font-weight:500;">${escapeHtml(new Date(dose.confirmed_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</span>
                </div>
                <button type="button" class="btn btn-outline btn-sm btn-correct-dose" data-id="${escapeHtml(dose.id)}">Correct</button>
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
          const target = e.currentTarget;
          const doseId = target.getAttribute('data-id');
          target.disabled = true;
          try {
            await api.post(`/doses/${doseId}/take`, {});
            window.app.showToast('Dose confirmed as taken.', 'success');
            await this.loadDoses();
          } catch (err) {
            window.app.showToast(err.message, 'error');
            target.disabled = false;
          }
        });
      });

      listSlot.querySelectorAll('.btn-skip-dose').forEach(btn => {
        btn.addEventListener('click', async e => {
          const doseId = e.currentTarget.getAttribute('data-id');
          const resPrompt = await openPromptModal({
            title: 'Skip Scheduled Dose',
            label: 'Reason for skipping',
            placeholder: 'e.g. Held per clinician instruction',
            confirmLabel: 'Record Skip',
          });
          if (!resPrompt) return;
          try {
            await api.post(`/doses/${doseId}/skip`, { reason: resPrompt.value });
            window.app.showToast('Dose marked as skipped.', 'info');
            await this.loadDoses();
          } catch (err) {
            window.app.showToast(err.message, 'error');
          }
        });
      });

      listSlot.querySelectorAll('.btn-correct-dose').forEach(btn => {
        btn.addEventListener('click', async e => {
          const doseId = e.currentTarget.getAttribute('data-id');
          const resPrompt = await openPromptModal({
            title: 'Audit Status Correction',
            message: 'Changes are recorded in the permanent medication log.',
            selectLabel: 'Corrected Status',
            selectOptions: [
              { value: 'pending', label: 'Pending', selected: true },
              { value: 'skipped', label: 'Skipped' },
              { value: 'missed', label: 'Missed' },
              { value: 'taken', label: 'Taken' },
            ],
            label: 'Reason for correction',
            placeholder: 'Explain why this record is being corrected',
            confirmLabel: 'Save Correction',
          });
          if (!resPrompt) return;
          try {
            await api.post(`/doses/${doseId}/correct`, {
              newStatus: resPrompt.selected,
              reason: resPrompt.value,
            });
            window.app.showToast('Status corrected and logged.', 'success');
            await this.loadDoses();
          } catch (err) {
            window.app.showToast(err.message, 'error');
          }
        });
      });
    } catch (err) {
      listSlot.innerHTML = renderErrorState({
        title: 'Failed to load doses',
        message: err.message,
        retryId: 'btn-retry-schedule',
      });
      document.getElementById('btn-retry-schedule')?.addEventListener('click', () => this.loadDoses());
    }
  },
};
