import { api } from '../api.js';
import {
  escapeHtml,
  formatDateTimeShort,
  formatTime12h,
  icon,
  renderEmptyState,
  todayLocalIso,
} from '../utils.js';

export const calendarPage = {
  currentYear: new Date().getFullYear(),
  currentMonth: new Date().getMonth(),
  selectedDateStr: todayLocalIso(),

  async render() {
    return `
      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('calendar', 19)} Medication Calendar &amp; Dose History</h2>
          <p class="section-subtitle">Inspect daily confirmations, skipped doses, and overdue alerts across your full history.</p>
        </div>
      </div>

      <div class="split-aside-grid" style="grid-template-columns:1fr 360px;">
        <div class="calendar-container">
          <div class="calendar-header">
            <h3 id="cal-month-title" style="font-size:17px; font-weight:700;">—</h3>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button type="button" id="btn-cal-prev" class="btn btn-secondary btn-sm" aria-label="Previous month">Prev</button>
              <button type="button" id="btn-cal-today" class="btn btn-secondary btn-sm">Today</button>
              <button type="button" id="btn-cal-next" class="btn btn-secondary btn-sm" aria-label="Next month">Next</button>
            </div>
          </div>

          <div class="calendar-grid" id="calendar-grid-slot"></div>

          <div style="display:flex; gap:16px; margin-top:14px; font-size:12px; color:var(--text-muted); flex-wrap:wrap;">
            <span style="display:inline-flex; align-items:center; gap:6px;"><span class="cal-dot green"></span> Taken</span>
            <span style="display:inline-flex; align-items:center; gap:6px;"><span class="cal-dot yellow"></span> Pending</span>
            <span style="display:inline-flex; align-items:center; gap:6px;"><span class="cal-dot orange"></span> Overdue / Alerted</span>
          </div>
        </div>

        <div class="surface-card">
          <h3 class="surface-card-title" style="margin-bottom:4px;">Selected Date</h3>
          <p id="selected-date-label" style="font-size:13px; color:var(--primary-600); font-weight:600; margin-bottom:14px;"></p>
          <div id="selected-date-doses-slot" style="display:flex; flex-direction:column; gap:10px;">
            <div style="color:var(--text-muted); font-size:13px;">Loading records...</div>
          </div>
        </div>
      </div>
    `;
  },

  async init() {
    document.getElementById('btn-cal-prev')?.addEventListener('click', () => {
      this.currentMonth -= 1;
      if (this.currentMonth < 0) {
        this.currentMonth = 11;
        this.currentYear -= 1;
      }
      this.renderCalendar();
    });

    document.getElementById('btn-cal-next')?.addEventListener('click', () => {
      this.currentMonth += 1;
      if (this.currentMonth > 11) {
        this.currentMonth = 0;
        this.currentYear += 1;
      }
      this.renderCalendar();
    });

    document.getElementById('btn-cal-today')?.addEventListener('click', () => {
      const now = new Date();
      this.currentYear = now.getFullYear();
      this.currentMonth = now.getMonth();
      this.selectedDateStr = todayLocalIso();
      this.renderCalendar();
    });

    await this.renderCalendar();
  },

  async renderCalendar() {
    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const titleEl = document.getElementById('cal-month-title');
    if (titleEl) titleEl.textContent = `${monthNames[this.currentMonth]} ${this.currentYear}`;

    const grid = document.getElementById('calendar-grid-slot');
    if (!grid) return;

    grid.innerHTML = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
      .map(d => `<div class="calendar-day-header">${d}</div>`)
      .join('');

    const mm = String(this.currentMonth + 1).padStart(2, '0');
    const lastDay = new Date(this.currentYear, this.currentMonth + 1, 0).getDate();
    const startStr = `${this.currentYear}-${mm}-01`;
    const endStr = `${this.currentYear}-${mm}-${String(lastDay).padStart(2, '0')}`;
    const patientId = api.getActivePatientId();

    if (!patientId) {
      grid.innerHTML = `<div style="grid-column:1 / -1; padding:18px;">${renderEmptyState({
        iconName: 'users',
        title: 'No Patient Selected',
        description: 'Select an authorized patient under Patients to inspect calendar history.',
        actionsHtml: '<a href="#patients" class="btn btn-primary btn-sm">Open Patients</a>',
      })}</div>`;
      this.loadDateDetails(this.selectedDateStr, []);
      return;
    }

    let monthDoses = [];
    try {
      const res = await api.get('/doses/history', { patientId, startDate: startStr, endDate: endStr, limit: 250 });
      monthDoses = res.history || [];
    } catch (err) {
      window.app?.showToast(err.message, 'error');
    }

    const dosesByDate = {};
    for (const d of monthDoses) {
      if (!dosesByDate[d.scheduled_date]) dosesByDate[d.scheduled_date] = [];
      dosesByDate[d.scheduled_date].push(d);
    }

    const firstDay = new Date(this.currentYear, this.currentMonth, 1);
    const startDow = firstDay.getDay() === 0 ? 7 : firstDay.getDay();

    for (let i = 1; i < startDow; i++) {
      const blank = document.createElement('div');
      blank.style.minHeight = '54px';
      grid.appendChild(blank);
    }

    for (let day = 1; day <= lastDay; day++) {
      const dayStr = `${this.currentYear}-${mm}-${String(day).padStart(2, '0')}`;
      const dayDoses = dosesByDate[dayStr] || [];
      const dots = [];
      if (dayDoses.some(d => d.status === 'taken')) dots.push('<span class="cal-dot green" title="Taken"></span>');
      if (dayDoses.some(d => d.status === 'pending')) dots.push('<span class="cal-dot yellow" title="Pending"></span>');
      if (dayDoses.some(d => d.status === 'overdue' || d.caretaker_alert_sent)) dots.push('<span class="cal-dot orange" title="Overdue"></span>');

      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = `calendar-cell ${dayStr === this.selectedDateStr ? 'is-selected' : ''}`;
      cell.setAttribute('aria-label', `${dayStr}, ${dayDoses.length} dose record${dayDoses.length === 1 ? '' : 's'}`);
      cell.style.font = 'inherit';
      cell.style.textAlign = 'left';
      cell.innerHTML = `
        <span class="calendar-date-num">${day}</span>
        <div class="calendar-pills">${dots.join('')}</div>
      `;
      cell.addEventListener('click', () => {
        grid.querySelectorAll('.calendar-cell').forEach(c => c.classList.remove('is-selected'));
        cell.classList.add('is-selected');
        this.selectedDateStr = dayStr;
        this.loadDateDetails(dayStr, dayDoses);
      });
      grid.appendChild(cell);
    }

    this.loadDateDetails(this.selectedDateStr, dosesByDate[this.selectedDateStr] || []);
  },

  async loadDateDetails(dateStr, doses = []) {
    const label = document.getElementById('selected-date-label');
    const slot = document.getElementById('selected-date-doses-slot');
    if (!slot) return;

    if (label) {
      label.textContent = new Date(`${dateStr}T00:00:00`).toLocaleDateString(undefined, {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      });
    }

    if (doses.length === 0) {
      slot.innerHTML = renderEmptyState({
        iconName: 'calendar',
        title: 'No Dose Records',
        description: 'No scheduled doses were recorded for this date.',
      });
      return;
    }

    slot.innerHTML = doses.map(d => {
      const med = d.medicines || d.medicine || {};
      return `
        <div style="padding:12px; border:1px solid var(--border-color); border-radius:var(--radius-md); background:var(--bg-surface-alt);">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <strong style="font-size:13.5px;">${escapeHtml(med.name || 'Medicine')}</strong>
            <span class="status-badge status-${escapeHtml(d.status)}">${escapeHtml(d.status)}</span>
          </div>
          <div style="font-size:12px; color:var(--text-secondary); margin-top:4px;">
            ${escapeHtml(formatTime12h(d.scheduled_time))} • ${escapeHtml(d.dose_quantity || 1)} unit(s)
          </div>
          ${d.confirmed_at ? `<div style="font-size:11.5px; color:var(--emerald-600); margin-top:3px;">Confirmed ${escapeHtml(formatDateTimeShort(d.confirmed_at))}</div>` : ''}
          ${d.skip_reason ? `<div style="font-size:11.5px; color:var(--status-pending-text); margin-top:3px;">Skip reason: ${escapeHtml(d.skip_reason)}</div>` : ''}
        </div>
      `;
    }).join('');
  },
};
