import { auth } from './auth.js';
import { loginPage } from './pages/loginPage.js';
import { dashboardPage } from './pages/dashboardPage.js';
import { schedulePage } from './pages/schedulePage.js';
import { medicinesPage } from './pages/medicinesPage.js';
import { medicineDetailPage } from './pages/medicineDetailPage.js';
import { inventoryPage } from './pages/inventoryPage.js';
import { analyticsPage } from './pages/analyticsPage.js';
import { calendarPage } from './pages/calendarPage.js';
import { prescriptionsPage } from './pages/prescriptionsPage.js';
import { doctorsPage } from './pages/doctorsPage.js';
import { caretakersPage } from './pages/caretakersPage.js';
import { patientsPage } from './pages/patientsPage.js';
import { notificationsPage } from './pages/notificationsPage.js';
import { settingsPage } from './pages/settingsPage.js';
import { profilePage } from './pages/profilePage.js';
import { adminPage } from './pages/adminPage.js';

const PAGE_META = {
  dashboard: { title: 'Dashboard', subtitle: 'Daily schedule, stock alerts, and adherence snapshot' },
  schedule: { title: "Today's Schedule", subtitle: 'Confirm intake, review overdue doses, and track timing' },
  calendar: { title: 'History & Calendar', subtitle: 'Complete dose history and daily audit log' },
  medicines: { title: 'Medicines', subtitle: 'Prescribed medications, dosages, and daily schedules' },
  medicine: { title: 'Medicine Details', subtitle: 'Schedule configuration, stock level, and history' },
  inventory: { title: 'Inventory', subtitle: 'On-hand stock, supply estimates, and transaction ledger' },
  prescriptions: { title: 'Prescriptions', subtitle: 'Private prescription documents and advisory notes review' },
  doctors: { title: 'Doctors Directory', subtitle: 'Prescribing clinicians, specialties, and contact details' },
  caretakers: { title: 'Caretakers', subtitle: 'Manage consent, alert access, and revocable permissions' },
  patients: { title: 'Patients', subtitle: 'Authorized patient accounts and caretaker switching' },
  analytics: { title: 'Analytics & Reports', subtitle: 'Adherence trends and exportable CSV / PDF summaries' },
  notifications: { title: 'Notifications', subtitle: 'Alert feed and per-channel delivery verification' },
  settings: { title: 'Settings', subtitle: 'Channels, quiet hours, theme, and account preferences' },
  profile: { title: 'Profile', subtitle: 'Personal details, timezone, and emergency contacts' },
  admin: { title: 'Admin Console', subtitle: 'Server-audited account roles, status, and audit trail' },
};

const routes = {
  login: loginPage,
  register: loginPage,
  dashboard: dashboardPage,
  schedule: schedulePage,
  medicines: medicinesPage,
  inventory: inventoryPage,
  analytics: analyticsPage,
  calendar: calendarPage,
  prescriptions: prescriptionsPage,
  doctors: doctorsPage,
  caretakers: caretakersPage,
  patients: patientsPage,
  notifications: notificationsPage,
  settings: settingsPage,
  profile: profilePage,
  admin: adminPage,
};

export const router = {
  async navigate() {
    const rawHash = window.location.hash.slice(1) || 'dashboard';
    const [routeBaseRaw, routeParam] = rawHash.split('/');
    let routeKey = routeBaseRaw.toLowerCase();

    const isAuthed = auth.isAuthenticated();
    if (!isAuthed) {
      routeKey = routeKey === 'register' ? 'register' : 'login';
    } else if (routeKey === 'login' || routeKey === 'register') {
      routeKey = 'dashboard';
    }

    if (routeKey === 'admin' && auth.getUser()?.role !== 'admin') {
      routeKey = 'dashboard';
      window.app?.showToast('Admin console requires an administrator account.', 'warning');
    }

    const isDetailRoute = routeKey === 'medicine' && Boolean(routeParam);
    const page = isDetailRoute ? medicineDetailPage : (routes[routeKey] || dashboardPage);
    const activeNavKey = isDetailRoute ? 'medicines' : routeKey;

    const isAuthView = routeKey === 'login' || routeKey === 'register';
    const contentSlot = document.getElementById('main-content-slot');
    const sidebar = document.getElementById('main-sidebar');
    const topHeader = document.getElementById('main-header');
    const wrapper = document.getElementById('main-wrapper');

    if (sidebar) sidebar.style.display = isAuthView ? 'none' : 'flex';
    if (topHeader) topHeader.style.display = isAuthView ? 'none' : 'flex';
    if (wrapper) wrapper.classList.toggle('auth-mode', isAuthView);
    if (contentSlot) contentSlot.classList.toggle('auth-container', isAuthView);

    document.querySelectorAll('.nav-item').forEach(item => {
      item.classList.toggle('active', item.getAttribute('data-page') === activeNavKey);
    });

    const meta = PAGE_META[routeKey] || PAGE_META.dashboard;
    const headerTitle = document.getElementById('header-page-title');
    const headerSubtitle = document.getElementById('header-page-subtitle');
    if (headerTitle) headerTitle.textContent = meta.title;
    if (headerSubtitle) headerSubtitle.textContent = meta.subtitle;

    if (contentSlot) {
      contentSlot.innerHTML = await page.render(routeParam);
      if (typeof page.init === 'function') {
        await page.init(routeParam, routeKey);
      }
    }
  },

  init() {
    window.addEventListener('hashchange', () => this.navigate());
    this.navigate();
  },
};
