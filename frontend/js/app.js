import { auth } from './auth.js';
import { api } from './api.js';
import { router } from './router.js';
import { icon } from './utils.js';

const NAV_GROUPS = [
  {
    label: 'Overview',
    items: [
      { page: 'dashboard', label: 'Dashboard', icon: 'dashboard' },
      { page: 'schedule', label: "Today's Schedule", icon: 'clock' },
      { page: 'calendar', label: 'History & Calendar', icon: 'calendar' },
    ],
  },
  {
    label: 'Care & Supply',
    items: [
      { page: 'medicines', label: 'Medicines', icon: 'pill' },
      { page: 'inventory', label: 'Inventory', icon: 'package' },
      { page: 'prescriptions', label: 'Prescriptions', icon: 'fileText' },
      { page: 'doctors', label: 'Doctors', icon: 'stethoscope' },
    ],
  },
  {
    label: 'Collaboration',
    items: [
      { page: 'caretakers', label: 'Caretakers', icon: 'shield' },
      { page: 'patients', label: 'Patients', icon: 'users' },
      { page: 'analytics', label: 'Analytics', icon: 'chart' },
    ],
  },
  {
    label: 'Account',
    items: [
      { page: 'notifications', label: 'Notifications', icon: 'bell' },
      { page: 'settings', label: 'Settings', icon: 'settings' },
      { page: 'profile', label: 'Profile', icon: 'user' },
      { page: 'admin', label: 'Admin Console', icon: 'lock', adminOnly: true },
    ],
  },
];

class App {
  constructor() {
    this.toastContainer = null;
    this.pollHandle = null;
  }

  init() {
    this.toastContainer = document.getElementById('toast-container');
    this.initTheme();
    this.renderNavigation();
    this.initUserUI();
    this.initNotificationPolling();
    router.init();

    document.getElementById('btn-logout')?.addEventListener('click', () => {
      auth.logout();
    });

    document.getElementById('btn-toggle-theme')?.addEventListener('click', () => {
      this.toggleTheme();
    });

    const menuBtn = document.getElementById('btn-toggle-menu');
    const sidebar = document.getElementById('main-sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');

    const closeMobileMenu = () => {
      sidebar?.classList.remove('mobile-open');
      backdrop?.classList.remove('active');
      menuBtn?.setAttribute('aria-expanded', 'false');
    };

    menuBtn?.addEventListener('click', () => {
      const isOpen = sidebar?.classList.toggle('mobile-open');
      backdrop?.classList.toggle('active', Boolean(isOpen));
      menuBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    });

    backdrop?.addEventListener('click', closeMobileMenu);

    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        closeMobileMenu();
        document.querySelectorAll('.modal-backdrop.active').forEach(m => {
          if (m.id) m.classList.remove('active');
        });
      }
    });
  }

  renderNavigation() {
    const navList = document.getElementById('sidebar-nav-list');
    if (!navList) return;
    const user = auth.getUser();
    const isAdmin = user?.role === 'admin';

    let html = '';
    for (const group of NAV_GROUPS) {
      const visibleItems = group.items.filter(item => !item.adminOnly || isAdmin);
      if (visibleItems.length === 0) continue;
      html += `<div class="nav-section-label">${group.label}</div>`;
      for (const item of visibleItems) {
        html += `
          <a href="#${item.page}" class="nav-item" data-page="${item.page}">
            <span class="nav-icon">${icon(item.icon, 17)}</span>
            <span>${item.label}</span>
          </a>
        `;
      }
    }
    navList.innerHTML = html;

    const sidebar = document.getElementById('main-sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    navList.querySelectorAll('.nav-item').forEach(link => {
      link.addEventListener('click', () => {
        sidebar?.classList.remove('mobile-open');
        backdrop?.classList.remove('active');
      });
    });
  }

  initTheme() {
    const savedTheme = localStorage.getItem('meditrack_theme') || 'light';
    document.documentElement.setAttribute('data-theme', savedTheme);
    this.syncThemeIcon(savedTheme);
  }

  syncThemeIcon(theme) {
    const btn = document.getElementById('btn-toggle-theme');
    if (btn) btn.innerHTML = icon(theme === 'dark' ? 'sun' : 'moon', 17);
  }

  toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('meditrack_theme', next);
    this.syncThemeIcon(next);
    this.showToast(`Switched to ${next} theme`, 'info');
  }

  initUserUI() {
    this.renderNavigation();
    const user = auth.getUser();
    if (!user) return;

    const nameEl = document.getElementById('sidebar-user-name');
    const roleEl = document.getElementById('sidebar-user-role');
    const avatarEl = document.getElementById('sidebar-user-avatar');

    if (nameEl) nameEl.textContent = user.full_name || user.email;
    if (roleEl) roleEl.textContent = user.role || 'patient';
    if (avatarEl) {
      avatarEl.textContent = (user.full_name || user.email || 'M').charAt(0).toUpperCase();
    }
  }

  showToast(message, type = 'info') {
    if (!this.toastContainer) return;

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;

    const iconWrap = document.createElement('span');
    iconWrap.innerHTML = icon(
      type === 'success' ? 'checkCircle' : type === 'error' ? 'alert' : type === 'warning' ? 'alert' : 'info',
      16
    );
    iconWrap.style.display = 'inline-flex';
    iconWrap.style.color =
      type === 'success'
        ? 'var(--emerald-500)'
        : type === 'error'
        ? '#dc2626'
        : type === 'warning'
        ? '#d97706'
        : 'var(--primary-600)';

    const textEl = document.createElement('span');
    textEl.textContent = String(message ?? '');
    textEl.style.flex = '1';

    toast.appendChild(iconWrap);
    toast.appendChild(textEl);
    this.toastContainer.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(8px)';
      setTimeout(() => toast.remove(), 220);
    }, 3800);
  }

  async refreshNotificationBadge() {
    if (!auth.isAuthenticated()) return;
    try {
      const res = await api.get('/notifications', { limit: 20 });
      const unreadCount = (res.notifications || []).filter(n => !n.is_read).length;
      const badgeDot = document.getElementById('notif-badge-dot');
      if (badgeDot) badgeDot.style.display = unreadCount > 0 ? 'block' : 'none';
    } catch {
      // Ignore transient polling failures
    }
  }

  initNotificationPolling() {
    this.refreshNotificationBadge();
    if (this.pollHandle) clearInterval(this.pollHandle);
    this.pollHandle = setInterval(() => this.refreshNotificationBadge(), 30000);
  }
}

window.app = new App();
document.addEventListener('DOMContentLoaded', () => window.app.init());
