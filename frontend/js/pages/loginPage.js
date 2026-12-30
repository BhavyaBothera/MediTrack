import { auth } from '../auth.js';
import { router } from '../router.js';
import { icon } from '../utils.js';

export const loginPage = {
  render() {
    const startRegister = window.location.hash.slice(1).toLowerCase() === 'register';

    return `
      <div class="auth-shell">
        <aside class="auth-brand-panel">
          <div>
            <div style="display:flex; align-items:center; gap:10px; font-weight:700; font-size:18px;">
              <div class="brand-icon" style="width:34px; height:34px;">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round">
                  <path d="M12 5v14M5 12h14"/>
                </svg>
              </div>
              <span>MediTrack</span>
            </div>
            <h1>Reliable medication schedules built around clinical clarity.</h1>
            <p>
              Track prescribed medicines, confirm doses with full audit history, coordinate revocable caretaker alerts, and monitor real stock levels in one secure workspace.
            </p>
            <ul class="auth-feature-list">
              <li><span class="auth-feature-icon">${icon('checkCircle', 16)}</span> Explicit dose confirmation — never auto-marked as taken</li>
              <li><span class="auth-feature-icon">${icon('shield', 16)}</span> Patient-controlled, revocable caretaker permissions</li>
              <li><span class="auth-feature-icon">${icon('lock', 16)}</span> Private prescription storage with temporary signed links</li>
              <li><span class="auth-feature-icon">${icon('bell', 16)}</span> Transparent multi-channel delivery &amp; retry tracking</li>
            </ul>
          </div>
          <div style="font-size:12px; color:#64748b; line-height:1.5;">
            MediTrack is an adherence tracking platform and does not diagnose, prescribe, or modify treatments. Always follow your licensed physician's instructions.
          </div>
        </aside>

        <section class="auth-form-panel">
          <div class="auth-card">
            <div style="margin-bottom:22px;">
              <h2 id="auth-heading" style="font-size:21px; font-weight:700; letter-spacing:-0.02em; color:var(--text-primary);">
                ${startRegister ? 'Create your account' : 'Sign in to MediTrack'}
              </h2>
              <p id="auth-subheading" style="font-size:13px; color:var(--text-muted); margin-top:4px;">
                ${startRegister ? 'Register as a patient or caretaker to get started.' : 'Enter your credentials to access your care workspace.'}
              </p>
            </div>

            <div class="auth-tabs">
              <button type="button" id="tab-login-btn" class="auth-tab ${startRegister ? '' : 'active'}">Sign In</button>
              <button type="button" id="tab-register-btn" class="auth-tab ${startRegister ? 'active' : ''}">Register</button>
            </div>

            <div id="auth-error-box" class="notice-banner notice-danger" style="display:none; margin-bottom:16px;"></div>

            <form id="login-form" style="display:${startRegister ? 'none' : 'block'};">
              <div class="form-group">
                <label class="form-label" for="login-email">Email Address</label>
                <input type="email" id="login-email" class="form-control" placeholder="you@example.com" autocomplete="email" required />
              </div>
              <div class="form-group">
                <label class="form-label" for="login-password">Password</label>
                <input type="password" id="login-password" class="form-control" placeholder="Enter your password" autocomplete="current-password" required />
              </div>
              <button type="submit" id="btn-login-submit" class="btn btn-primary" style="width:100%; margin-top:6px;">
                Sign In
              </button>
            </form>

            <form id="register-form" style="display:${startRegister ? 'block' : 'none'};">
              <div class="form-group">
                <label class="form-label" for="reg-name">Full Name</label>
                <input type="text" id="reg-name" class="form-control" placeholder="Full name" autocomplete="name" required minlength="2" />
              </div>
              <div class="form-group">
                <label class="form-label" for="reg-email">Email Address</label>
                <input type="email" id="reg-email" class="form-control" placeholder="you@example.com" autocomplete="email" required />
              </div>
              <div class="form-group">
                <label class="form-label" for="reg-password">Password</label>
                <input type="password" id="reg-password" class="form-control" placeholder="Minimum 8 characters" autocomplete="new-password" required minlength="8" />
              </div>
              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="reg-role">Account Type</label>
                  <select id="reg-role" class="form-select">
                    <option value="patient">Patient</option>
                    <option value="caretaker">Caretaker</option>
                  </select>
                </div>
                <div class="form-group">
                  <label class="form-label" for="reg-phone">Phone (Optional)</label>
                  <input type="tel" id="reg-phone" class="form-control" placeholder="+91 ..." autocomplete="tel" />
                </div>
              </div>
              <div class="form-group">
                <label class="form-label" for="reg-tz">Timezone</label>
                <select id="reg-tz" class="form-select">
                  <option value="Asia/Kolkata">Asia/Kolkata (IST)</option>
                  <option value="UTC">UTC</option>
                  <option value="America/New_York">America/New_York (ET)</option>
                  <option value="America/Los_Angeles">America/Los_Angeles (PT)</option>
                  <option value="Europe/London">Europe/London (UK)</option>
                  <option value="Europe/Berlin">Europe/Berlin (CET)</option>
                  <option value="Asia/Singapore">Asia/Singapore (SGT)</option>
                  <option value="Australia/Sydney">Australia/Sydney (AEST)</option>
                </select>
              </div>
              <button type="submit" id="btn-register-submit" class="btn btn-primary" style="width:100%; margin-top:6px;">
                Create Account
              </button>
              <span class="form-hint" style="text-align:center; margin-top:10px;">
                Administrative accounts can only be provisioned server-side.
              </span>
            </form>
          </div>
        </section>
      </div>
    `;
  },

  init() {
    const tabLogin = document.getElementById('tab-login-btn');
    const tabRegister = document.getElementById('tab-register-btn');
    const loginForm = document.getElementById('login-form');
    const registerForm = document.getElementById('register-form');
    const heading = document.getElementById('auth-heading');
    const subheading = document.getElementById('auth-subheading');
    const errorBox = document.getElementById('auth-error-box');

    const showError = msg => {
      if (!errorBox) return;
      errorBox.textContent = msg;
      errorBox.style.display = 'flex';
    };
    const clearError = () => {
      if (errorBox) errorBox.style.display = 'none';
    };

    const switchTab = mode => {
      clearError();
      const isReg = mode === 'register';
      tabLogin?.classList.toggle('active', !isReg);
      tabRegister?.classList.toggle('active', isReg);
      if (loginForm) loginForm.style.display = isReg ? 'none' : 'block';
      if (registerForm) registerForm.style.display = isReg ? 'block' : 'none';
      if (heading) heading.textContent = isReg ? 'Create your account' : 'Sign in to MediTrack';
      if (subheading) {
        subheading.textContent = isReg
          ? 'Register as a patient or caretaker to get started.'
          : 'Enter your credentials to access your care workspace.';
      }
    };

    tabLogin?.addEventListener('click', () => switchTab('login'));
    tabRegister?.addEventListener('click', () => switchTab('register'));

    loginForm?.addEventListener('submit', async e => {
      e.preventDefault();
      clearError();
      const submitBtn = document.getElementById('btn-login-submit');
      if (submitBtn) submitBtn.disabled = true;

      try {
        await auth.login(
          document.getElementById('login-email').value.trim(),
          document.getElementById('login-password').value
        );
        window.app.initUserUI();
        window.app.refreshNotificationBadge();
        window.app.showToast('Signed in successfully.', 'success');
        if (window.location.hash === '#dashboard') router.navigate();
        else window.location.hash = '#dashboard';
      } catch (err) {
        showError(err.message || 'Sign in failed.');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    registerForm?.addEventListener('submit', async e => {
      e.preventDefault();
      clearError();
      const submitBtn = document.getElementById('btn-register-submit');
      if (submitBtn) submitBtn.disabled = true;

      try {
        const res = await auth.register({
          fullName: document.getElementById('reg-name').value.trim(),
          email: document.getElementById('reg-email').value.trim(),
          password: document.getElementById('reg-password').value,
          role: document.getElementById('reg-role').value,
          phone: document.getElementById('reg-phone').value.trim() || undefined,
          timezone: document.getElementById('reg-tz').value,
        });

        if (res.session?.access_token) {
          window.app.initUserUI();
          window.app.refreshNotificationBadge();
          window.app.showToast('Account created successfully.', 'success');
          if (window.location.hash === '#dashboard') router.navigate();
          else window.location.hash = '#dashboard';
        } else {
          window.app.showToast(res.message || 'Account created. Verify your email before signing in.', 'info');
          switchTab('login');
        }
      } catch (err) {
        showError(err.message || 'Registration failed.');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  },
};
