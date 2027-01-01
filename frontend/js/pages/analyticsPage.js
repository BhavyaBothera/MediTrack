import { api } from '../api.js';
import { escapeHtml, icon, renderEmptyState, renderErrorState } from '../utils.js';

export const analyticsPage = {
  selectedDays: 30,

  async render() {
    return `
      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('chart', 19)} Adherence Analytics &amp; Reports</h2>
          <p class="section-subtitle">Metrics reflect only recorded doses — no estimated or fabricated percentages.</p>
        </div>
        <div class="section-actions">
          <button type="button" id="btn-export-csv" class="btn btn-outline btn-sm">${icon('download', 14)} Export CSV</button>
          <button type="button" id="btn-export-pdf" class="btn btn-primary btn-sm">${icon('fileText', 14)} Export PDF</button>
        </div>
      </div>

      <div class="filter-bar">
        <button type="button" class="filter-pill ${this.selectedDays === 7 ? 'active' : ''}" data-days="7">Last 7 Days</button>
        <button type="button" class="filter-pill ${this.selectedDays === 30 ? 'active' : ''}" data-days="30">Last 30 Days</button>
        <button type="button" class="filter-pill ${this.selectedDays === 90 ? 'active' : ''}" data-days="90">Last 90 Days</button>
      </div>

      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-header">
            <span class="stat-label">Adherence Rate</span>
            <div class="stat-icon tone-success">${icon('checkCircle', 16)}</div>
          </div>
          <div class="stat-value" id="ana-stat-adherence">—</div>
          <div class="stat-footer">Confirmed / scheduled</div>
        </div>
        <div class="stat-card">
          <div class="stat-header">
            <span class="stat-label">Scheduled</span>
            <div class="stat-icon tone-info">${icon('calendar', 16)}</div>
          </div>
          <div class="stat-value" id="ana-stat-scheduled">—</div>
          <div class="stat-footer">Total in window</div>
        </div>
        <div class="stat-card">
          <div class="stat-header">
            <span class="stat-label">Confirmed Taken</span>
            <div class="stat-icon tone-success">${icon('check', 16)}</div>
          </div>
          <div class="stat-value" id="ana-stat-taken">—</div>
          <div class="stat-footer">Recorded confirmations</div>
        </div>
        <div class="stat-card">
          <div class="stat-header">
            <span class="stat-label">Avg Confirmation Delay</span>
            <div class="stat-icon tone-warning">${icon('clock', 16)}</div>
          </div>
          <div class="stat-value" id="ana-stat-delay">—</div>
          <div class="stat-footer">From scheduled time</div>
        </div>
      </div>

      <div class="chart-card">
        <div class="surface-card-header">
          <h3 class="surface-card-title">Daily Adherence Trend</h3>
          <span style="font-size:12px; color:var(--text-muted);">Emerald ≥ 80% • Amber ≥ 50% • Rose &lt; 50%</span>
        </div>
        <div class="bar-chart-container" id="trend-chart-slot">
          <div style="margin:auto; color:var(--text-muted); font-size:13px;">Loading trend...</div>
        </div>
      </div>

      <div class="surface-card">
        <div class="surface-card-header">
          <h3 class="surface-card-title">Medicine-Wise Breakdown</h3>
        </div>
        <div class="table-responsive">
          <table class="data-table">
            <thead>
              <tr>
                <th>Medicine</th>
                <th>Scheduled</th>
                <th>Taken</th>
                <th style="width:240px;">Compliance</th>
                <th style="text-align:right;">Rate</th>
              </tr>
            </thead>
            <tbody id="medicine-breakdown-body">
              <tr><td colspan="5" style="text-align:center; padding:28px; color:var(--text-muted);">Loading breakdown...</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    `;
  },

  async init() {
    document.querySelectorAll('.filter-pill').forEach(pill => {
      pill.addEventListener('click', e => {
        document.querySelectorAll('.filter-pill').forEach(p => p.classList.remove('active'));
        e.currentTarget.classList.add('active');
        this.selectedDays = Number.parseInt(e.currentTarget.getAttribute('data-days'), 10);
        this.loadMetrics();
      });
    });

    document.getElementById('btn-export-csv')?.addEventListener('click', () => this.exportReport('csv'));
    document.getElementById('btn-export-pdf')?.addEventListener('click', () => this.exportReport('pdf'));

    await this.loadMetrics();
  },

  async loadMetrics() {
    const patientId = api.getActivePatientId();
    const chartSlot = document.getElementById('trend-chart-slot');
    const tableBody = document.getElementById('medicine-breakdown-body');
    if (!patientId) {
      document.getElementById('ana-stat-adherence').textContent = '—';
      document.getElementById('ana-stat-scheduled').textContent = '0';
      document.getElementById('ana-stat-taken').textContent = '0';
      document.getElementById('ana-stat-delay').textContent = '—';
      if (chartSlot) {
        chartSlot.innerHTML = `<div style="width:100%;">${renderEmptyState({
          iconName: 'users',
          title: 'No Patient Selected',
          description: 'Select an authorized patient under Patients to view adherence metrics.',
          actionsHtml: '<a href="#patients" class="btn btn-primary btn-sm">Open Patients</a>',
        })}</div>`;
      }
      if (tableBody) {
        tableBody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding:24px; color:var(--text-muted);">No patient selected.</td></tr>`;
      }
      return;
    }

    try {
      const res = await api.get('/analytics', { patientId, days: this.selectedDays });
      const m = res.metrics;
      const adherenceEl = document.getElementById('ana-stat-adherence');
      if (!adherenceEl) return;

      adherenceEl.textContent = m.adherencePercentage !== null ? `${m.adherencePercentage}%` : '—';
      document.getElementById('ana-stat-scheduled').textContent = m.totalScheduled;
      document.getElementById('ana-stat-taken').textContent = m.totalTaken;
      document.getElementById('ana-stat-delay').textContent = m.averageConfirmationDelayMinutes !== null ? `${m.averageConfirmationDelayMinutes} min` : '—';

      if (chartSlot) {
        if (!m.dailyTrends || m.dailyTrends.length === 0) {
          chartSlot.innerHTML = `<div style="margin:auto; color:var(--text-muted); font-size:13px;">No scheduled doses in this period yet.</div>`;
        } else {
          chartSlot.innerHTML = m.dailyTrends.map(item => {
            const h = Math.max(8, Math.round((item.percentage / 100) * 145));
            const color = item.percentage >= 80 ? 'var(--emerald-500)' : item.percentage >= 50 ? '#d97706' : '#e11d48';
            return `
              <div class="bar-group" title="${escapeHtml(item.date)}: ${item.percentage}% (${item.taken}/${item.scheduled})">
                <span style="font-size:10px; font-weight:600; color:var(--text-muted);">${item.percentage}%</span>
                <div class="bar-fill" style="height:${h}px; background:${color};"></div>
                <span class="bar-label">${escapeHtml(item.date.slice(5))}</span>
              </div>
            `;
          }).join('');
        }
      }

      if (tableBody) {
        if (!m.medicineBreakdown || m.medicineBreakdown.length === 0) {
          tableBody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding:28px; color:var(--text-muted);">No scheduled doses recorded for this window.</td></tr>`;
        } else {
          tableBody.innerHTML = m.medicineBreakdown.map(item => {
            const color = item.percentage >= 80 ? 'var(--emerald-500)' : item.percentage >= 50 ? '#d97706' : '#e11d48';
            return `
              <tr>
                <td><a href="#medicine/${escapeHtml(item.medicineId)}" style="font-weight:700;">${escapeHtml(item.medicineName)}</a></td>
                <td>${escapeHtml(item.scheduled)}</td>
                <td>${escapeHtml(item.taken)}</td>
                <td>
                  <div class="progress-container">
                    <div class="progress-bar" style="width:${item.percentage}%; background:${color};"></div>
                  </div>
                </td>
                <td style="text-align:right; font-weight:700; color:${color};">${item.percentage}%</td>
              </tr>
            `;
          }).join('');
        }
      }
    } catch (err) {
      if (chartSlot) {
        chartSlot.innerHTML = `<div style="width:100%;">${renderErrorState({
          title: 'Unable to load adherence analytics',
          message: err.message,
          retryId: 'btn-retry-analytics',
        })}</div>`;
        document.getElementById('btn-retry-analytics')?.addEventListener('click', () => this.loadMetrics());
      } else {
        window.app.showToast(`Failed to load analytics: ${err.message}`, 'error');
      }
    }
  },

  async exportReport(format) {
    const patientId = api.getActivePatientId();
    if (!patientId) {
      window.app.showToast('Select a patient account before exporting.', 'warning');
      return;
    }
    const btn = document.getElementById(format === 'csv' ? 'btn-export-csv' : 'btn-export-pdf');
    if (btn) btn.disabled = true;
    try {
      const blob = await api.get(`/analytics/export/${format}`, { patientId, days: this.selectedDays });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `meditrack_adherence_${this.selectedDays}days.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
      window.app.showToast(`${format.toUpperCase()} report downloaded.`, 'success');
    } catch (err) {
      window.app.showToast(`Export failed: ${err.message}`, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  },
};
