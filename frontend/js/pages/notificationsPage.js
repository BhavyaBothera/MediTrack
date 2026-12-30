import { api } from '../api.js';
import {
  escapeHtml,
  formatDateTimeShort,
  icon,
  renderEmptyState,
  renderErrorState,
} from '../utils.js';

export const notificationsPage = {
  filterUnread: false,
  page: 1,

  async render() {
    return `
      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('bell', 19)} Notifications &amp; Delivery Log</h2>
          <p class="section-subtitle">Per-channel delivery state distinguishes verified LIVE sends from simulated, failed, or pending attempts.</p>
        </div>
        <div class="section-actions">
          <button type="button" id="btn-trigger-test-alert" class="btn btn-secondary btn-sm">Send Pipeline Test</button>
          <a href="#settings" class="btn btn-outline btn-sm">${icon('settings', 14)} Channel Preferences</a>
        </div>
      </div>

      <div class="filter-bar">
        <button type="button" class="filter-pill ${!this.filterUnread ? 'active' : ''}" data-notif-filter="all">All Alerts</button>
        <button type="button" class="filter-pill ${this.filterUnread ? 'active' : ''}" data-notif-filter="unread">Unread Only</button>
      </div>

      <div class="surface-card" style="padding:0; overflow:hidden;">
        <div style="padding:16px 20px; border-bottom:1px solid var(--border-color); display:flex; justify-content:space-between; align-items:center;">
          <h3 class="surface-card-title">Alert Feed</h3>
          <button type="button" id="btn-refresh-notifs" class="btn btn-outline btn-sm">${icon('refresh', 13)} Refresh</button>
        </div>
        <div id="notifications-feed-slot">
          <div style="padding:36px; text-align:center; color:var(--text-muted);">Loading notifications...</div>
        </div>
      </div>

      <div id="notifications-pagination-slot" style="display:flex; justify-content:center; gap:8px; margin-top:16px;"></div>
    `;
  },

  async init() {
    document.querySelectorAll('[data-notif-filter]').forEach(btn => {
      btn.addEventListener('click', e => {
        document.querySelectorAll('[data-notif-filter]').forEach(b => b.classList.remove('active'));
        e.currentTarget.classList.add('active');
        this.filterUnread = e.currentTarget.getAttribute('data-notif-filter') === 'unread';
        this.page = 1;
        this.loadNotifications();
      });
    });

    document.getElementById('btn-refresh-notifs')?.addEventListener('click', () => this.loadNotifications());

    const testBtn = document.getElementById('btn-trigger-test-alert');
    testBtn?.addEventListener('click', async () => {
      testBtn.disabled = true;
      try {
        await api.post('/notifications/test-trigger', { type: 'system' });
        window.app.showToast('Pipeline notification dispatched.', 'success');
        await this.loadNotifications();
        window.app.refreshNotificationBadge();
      } catch (err) {
        window.app.showToast(err.message, 'error');
      } finally {
        testBtn.disabled = false;
      }
    });

    await this.loadNotifications();
  },

  async loadNotifications() {
    const slot = document.getElementById('notifications-feed-slot');
    const pager = document.getElementById('notifications-pagination-slot');
    if (!slot) return;

    try {
      const pageLimit = this.filterUnread ? 100 : 30;
      const res = await api.get('/notifications', { page: this.page, limit: pageLimit });
      let notifs = res.notifications || [];
      if (this.filterUnread) {
        notifs = notifs.filter(n => !n.is_read);
      }

      if (notifs.length === 0) {
        slot.innerHTML = `<div style="padding:28px;">${renderEmptyState({
          iconName: 'bell',
          title: this.filterUnread ? 'All Caught Up' : 'No Notifications Yet',
          description: this.filterUnread
            ? 'You have no unread medication alerts.'
            : 'Medication reminders, overdue alerts, and low-stock notifications will appear here.',
        })}</div>`;
        if (pager) pager.innerHTML = '';
        return;
      }

      slot.innerHTML = notifs.map(n => {
        const iconClass = n.severity === 'critical' ? 'notif-critical' : n.severity === 'warning' ? 'notif-warning' : 'notif-info';
        const iconName = n.severity === 'critical' ? 'alert' : n.severity === 'warning' ? 'shieldAlert' : 'bell';
        const logs = Array.isArray(n.delivery_logs) ? n.delivery_logs : [];

        const pillsHtml = logs.map(l => {
          const ch = String(l.channel || '').toUpperCase();
          if (l.channel === 'in_app') {
            return `<span class="meta-chip chip-info">IN-APP: ${escapeHtml(String(l.status || 'saved').toUpperCase())}</span>`;
          }
          if (l.status === 'simulated_test_mode' || l.is_simulated) {
            return `<span class="meta-chip">${escapeHtml(ch)}: SIMULATED</span>`;
          }
          if (l.status === 'delivered') {
            return `<span class="meta-chip chip-success">${escapeHtml(ch)}: LIVE</span>`;
          }
          if (l.status === 'failed' || l.status === 'dead_letter') {
            return `<span class="meta-chip chip-danger">${escapeHtml(ch)}: ${escapeHtml(String(l.status).toUpperCase())}</span>`;
          }
          return `<span class="meta-chip chip-warning">${escapeHtml(ch)}: ${escapeHtml(String(l.status || 'pending').toUpperCase())}</span>`;
        }).join('');

        return `
          <div class="notification-item ${!n.is_read ? 'unread' : ''}">
            <div class="notification-icon ${iconClass}">${icon(iconName, 16)}</div>
            <div style="flex:1; min-width:0;">
              <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; flex-wrap:wrap;">
                <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                  <strong style="font-size:14px;">${escapeHtml(n.title)}</strong>
                  ${n.is_simulated ? '<span class="meta-chip" style="font-size:10px;">Simulated</span>' : ''}
                  ${n.external_delivery_status ? `<span class="meta-chip" style="font-size:10px;">Ext: ${escapeHtml(n.external_delivery_status)}</span>` : ''}
                </div>
                <span style="font-size:11.5px; color:var(--text-muted);">${escapeHtml(formatDateTimeShort(n.created_at))}</span>
              </div>
              <p style="font-size:13px; color:var(--text-secondary); margin-top:4px; line-height:1.45;">${escapeHtml(n.message)}</p>
              <div style="display:flex; justify-content:space-between; align-items:center; margin-top:9px; gap:8px; flex-wrap:wrap;">
                <div style="display:flex; gap:5px; flex-wrap:wrap;">${pillsHtml || `<span class="meta-chip">Status: ${escapeHtml(n.status)}</span>`}</div>
                ${!n.is_read
                  ? `<button type="button" class="btn btn-outline btn-sm btn-mark-read" data-id="${escapeHtml(n.id)}">Mark Read</button>`
                  : '<span style="font-size:12px; color:var(--emerald-600); font-weight:600;">Read</span>'}
              </div>
            </div>
          </div>
        `;
      }).join('');

      slot.querySelectorAll('.btn-mark-read').forEach(btn => {
        btn.addEventListener('click', async e => {
          const id = e.currentTarget.getAttribute('data-id');
          try {
            await api.post(`/notifications/${id}/read`, {});
            await this.loadNotifications();
            window.app.refreshNotificationBadge();
          } catch (err) {
            window.app.showToast(err.message, 'error');
          }
        });
      });

      const total = res.pagination?.total ?? notifs.length;
      const totalPages = this.filterUnread ? 1 : Math.max(1, Math.ceil(total / 30));
      if (pager) {
        pager.innerHTML = totalPages > 1
          ? `
            <button type="button" class="btn btn-outline btn-sm" id="notif-prev" ${this.page <= 1 ? 'disabled' : ''}>Previous</button>
            <span style="font-size:12.5px; color:var(--text-muted); align-self:center;">Page ${this.page} of ${totalPages}</span>
            <button type="button" class="btn btn-outline btn-sm" id="notif-next" ${this.page >= totalPages ? 'disabled' : ''}>Next</button>
          `
          : '';
        document.getElementById('notif-prev')?.addEventListener('click', () => {
          this.page -= 1;
          this.loadNotifications();
        });
        document.getElementById('notif-next')?.addEventListener('click', () => {
          this.page += 1;
          this.loadNotifications();
        });
      }
    } catch (err) {
      slot.innerHTML = `<div style="padding:20px;">${renderErrorState({ title: 'Unable to load notifications', message: err.message, retryId: 'btn-retry-notifs' })}</div>`;
      document.getElementById('btn-retry-notifs')?.addEventListener('click', () => this.loadNotifications());
    }
  },
};
