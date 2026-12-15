(() => {
  const tr = (key) => window.StudioI18n?.t?.(key) || key;
  const tf = (key, values) => window.StudioI18n?.format?.(key, values) || tr(key);
  const loginForm = document.getElementById('login-form');
  const registerForm = document.getElementById('register-form');
  const resetForm = document.getElementById('reset-form');
  const authMode = document.getElementById('auth-mode');
  const loginTitle = document.getElementById('login-title');
  const loginSubtitle = document.getElementById('login-subtitle');
  const registerTab = document.getElementById('register-tab');
  const loginSubmit = document.getElementById('login-submit');
  const registerSubmit = document.getElementById('register-submit');
  const resetSubmit = document.getElementById('reset-submit');
  const resetBack = document.getElementById('reset-back');
  const forgotPasswordTrigger = document.getElementById('forgot-password-trigger');
  const loginError = document.getElementById('login-error');
  const registerError = document.getElementById('register-error');
  const registerSuccess = document.getElementById('register-success');
  const resetError = document.getElementById('reset-error');
  const resetSuccess = document.getElementById('reset-success');
  const username = document.getElementById('username');
  const password = document.getElementById('password');
  const registerUsername = document.getElementById('register-username');
  const registerDisplayName = document.getElementById('register-display-name');
  const registerPassword = document.getElementById('register-password');
  const registerPasswordConfirm = document.getElementById('register-password-confirm');
  const resetUsername = document.getElementById('reset-username');
  const resetPassword = document.getElementById('reset-password');
  const resetPasswordConfirm = document.getElementById('reset-password-confirm');
  const rememberPassword = document.getElementById('remember-password');
  const rememberedLoginKey = 'infinite_canvas_remembered_login';
  let currentMode = 'login';

  const clearRememberedLogin = () => {
    try { localStorage.removeItem(rememberedLoginKey); } catch (_) {}
  };

  const loadRememberedLogin = () => {
    try {
      const saved = JSON.parse(localStorage.getItem(rememberedLoginKey) || 'null');
      if (!saved || typeof saved.username !== 'string' || typeof saved.password !== 'string') return;
      username.value = saved.username;
      password.value = saved.password;
      rememberPassword.checked = true;
    } catch (_) {
      clearRememberedLogin();
    }
  };

  const saveRememberedLogin = () => {
    if (!rememberPassword.checked) {
      clearRememberedLogin();
      return;
    }
    try {
      localStorage.setItem(rememberedLoginKey, JSON.stringify({
        username: username.value.trim(),
        password: password.value,
      }));
    } catch (_) {}
  };

  const showMessage = (element, message) => {
    element.textContent = message || element.textContent;
    element.hidden = !message;
  };

  const setBusy = (button, busy) => {
    button.disabled = busy;
    button.loading = busy;
  };

  const applyModeCopy = () => {
    const resetting = currentMode === 'reset';
    if (loginTitle) loginTitle.textContent = tr(resetting ? 'auth.forgotPasswordTitle' : 'auth.enterStudio');
    if (loginSubtitle) loginSubtitle.textContent = tr(resetting ? 'auth.forgotPasswordSubtitle' : 'auth.loginSubtitle');
  };

  const applyTranslatedComponentLabels = () => {
    authMode.setAttribute('label', tr('auth.accountActions'));
    document.querySelector('.login-card').setAttribute('label', tr('auth.workspaceAccess'));
    document.getElementById('username-field').setAttribute('label', tr('auth.account'));
    document.getElementById('password-field').setAttribute('label', tr('auth.password'));
    document.getElementById('register-username-field').setAttribute('label', tr('auth.loginAccount'));
    document.getElementById('register-username-field').setAttribute('hint', tr('auth.usernameHelp'));
    document.getElementById('register-display-name-field').setAttribute('label', `${tr('auth.displayName')} · ${tr('auth.optional')}`);
    document.getElementById('register-password-field').setAttribute('label', tr('auth.password'));
    document.getElementById('register-password-confirm-field').setAttribute('label', tr('auth.confirmPassword'));
    document.getElementById('reset-username-field').setAttribute('label', tr('auth.loginAccount'));
    document.getElementById('reset-password-field').setAttribute('label', tr('auth.newPassword'));
    document.getElementById('reset-password-field').setAttribute('hint', tr('auth.passwordMinLengthHint'));
    document.getElementById('reset-password-confirm-field').setAttribute('label', tr('auth.confirmNewPassword'));
    rememberPassword.setAttribute('label', tr('auth.rememberPassword'));
    rememberPassword.setAttribute('hint', tr('auth.localOnly'));
    applyModeCopy();
  };

  const focusControl = async (control) => {
    await customElements.whenDefined(control.localName);
    await control.updateComplete;
    requestAnimationFrame(() => {
      if (!control.closest('[hidden]') && control.getClientRects().length) control.focus();
    });
  };

  const setMode = (mode) => {
    const resetting = mode === 'reset';
    const registering = mode === 'register' && !registerTab.hidden;
    currentMode = resetting ? 'reset' : (registering ? 'register' : 'login');
    authMode.hidden = resetting;
    if (!resetting) authMode.setAttribute('value', registering ? 'register' : 'login');
    loginForm.hidden = resetting || registering;
    registerForm.hidden = resetting || !registering;
    resetForm.hidden = !resetting;
    showMessage(loginError, '');
    showMessage(registerError, '');
    showMessage(registerSuccess, '');
    showMessage(resetError, '');
    showMessage(resetSuccess, '');
    applyModeCopy();
    if (resetting) {
      const currentResetUsername = String(resetUsername.value || '').trim();
      const currentLoginUsername = String(username.value || '').trim();
      if (!currentResetUsername && currentLoginUsername) {
        resetUsername.value = currentLoginUsername;
      }
      focusControl(String(resetUsername.value || '').trim() ? resetPassword : resetUsername);
      return;
    }
    focusControl(registering ? registerUsername : username);
  };

  authMode.addEventListener('ic-change', (event) => setMode(event.detail.value));
  forgotPasswordTrigger.addEventListener('click', () => setMode('reset'));
  resetBack.addEventListener('click', () => setMode('login'));
  rememberPassword.addEventListener('change', () => {
    if (!rememberPassword.checked) clearRememberedLogin();
  });
  window.addEventListener('studio-lang-change', applyTranslatedComponentLabels);
  applyTranslatedComponentLabels();

  Promise.all([
    customElements.whenDefined('ic-input'),
    customElements.whenDefined('ic-checkbox'),
    customElements.whenDefined('ic-button'),
  ]).then(loadRememberedLogin);

  window.AccountSession.start({
    endpoint: '/api/auth/me',
    onAuthenticated() {
      window.location.replace('/');
      return false;
    },
    onUnauthenticated() {
      focusControl(username);
      return true;
    },
  });

  const refreshRegistrationStatus = () => fetch('/api/auth/registration', { credentials: 'omit', cache: 'no-store' })
    .then((response) => response.ok ? response.json() : Promise.reject(new Error()))
    .then((status) => {
      registerTab.hidden = !status.enabled;
      if (!status.enabled) {
        if (currentMode === 'register') setMode('login');
        return;
      }
      registerSubmit.disabled = status.remaining <= 0;
    })
    .catch(() => {
      registerTab.hidden = true;
      if (currentMode === 'register') setMode('login');
    });
  refreshRegistrationStatus();

  loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    showMessage(loginError, '');
    setBusy(loginSubmit, true);
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: username.value.trim(),
          password: password.value,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.detail || tr('auth.loginFailed'));
      if (payload.user?.role === 'guest') {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
        throw new Error(tr('auth.guestCannotEnter'));
      }
      saveRememberedLogin();
      window.location.replace('/');
    } catch (reason) {
      showMessage(loginError, reason.message || tr('auth.loginRetry'));
      setBusy(loginSubmit, false);
    }
  });

  registerForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    showMessage(registerError, '');
    showMessage(registerSuccess, '');
    const nextPassword = registerPassword.value;
    if (nextPassword !== registerPasswordConfirm.value) {
      showMessage(registerError, tr('auth.passwordMismatch'));
      return;
    }
    setBusy(registerSubmit, true);
    try {
      const response = await fetch('/api/auth/register', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: registerUsername.value.trim(),
          display_name: String(registerDisplayName.value || '').trim(),
          password: nextPassword,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.detail || tr('auth.createFailed'));
      registerForm.reset();
      showMessage(registerSuccess, tf('auth.applicationSubmitted', { username: payload.application?.username || '' }));
      setBusy(registerSubmit, false);
      refreshRegistrationStatus();
    } catch (reason) {
      showMessage(registerError, reason.message || tr('auth.createRetry'));
      setBusy(registerSubmit, false);
    }
  });

  resetForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    showMessage(resetError, '');
    showMessage(resetSuccess, '');
    const targetUsername = String(resetUsername.value || '').trim();
    const nextPassword = String(resetPassword.value || '');
    const confirmPassword = String(resetPasswordConfirm.value || '');
    if (!targetUsername) {
      showMessage(resetError, tr('auth.usernameRequired'));
      focusControl(resetUsername);
      return;
    }
    if (nextPassword.length < 8) {
      showMessage(resetError, tr('auth.passwordTooShort'));
      focusControl(resetPassword);
      return;
    }
    if (nextPassword !== confirmPassword) {
      showMessage(resetError, tr('auth.passwordMismatch'));
      focusControl(resetPasswordConfirm);
      return;
    }
    setBusy(resetSubmit, true);
    try {
      const response = await fetch('/api/auth/password-reset-requests', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: targetUsername,
          new_password: nextPassword,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.detail || tr('auth.passwordResetSubmitFailed'));
      resetPassword.value = '';
      resetPasswordConfirm.value = '';
      showMessage(resetSuccess, tf('auth.passwordResetSubmitted', { username: payload.request?.username || targetUsername }));
    } catch (reason) {
      showMessage(resetError, reason.message || tr('auth.passwordResetSubmitRetry'));
    } finally {
      setBusy(resetSubmit, false);
    }
  });
})();
