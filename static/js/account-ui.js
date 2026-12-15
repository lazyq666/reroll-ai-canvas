(() => {
  const roleKeys = { admin: 'auth.admin', designer: 'auth.designer', guest: 'auth.guest' };
  const rememberedLoginKey = 'infinite_canvas_remembered_login';
  let currentUser = null;

  const tr = key => window.StudioI18n?.t?.(key) || key;
  const byId = id => document.getElementById(id);

  function applyChangePasswordLabels() {
    byId('change-password-dialog')?.setAttribute('label', tr('auth.changePassword'));
    byId('current-password-field')?.setAttribute('label', tr('auth.currentPassword'));
    byId('new-password-field')?.setAttribute('label', tr('auth.newPassword'));
    byId('new-password-field')?.setAttribute('hint', tr('auth.passwordMinLengthHint'));
    byId('confirm-new-password-field')?.setAttribute('label', tr('auth.confirmNewPassword'));
  }

  function showChangePasswordError(message) {
    const alert = byId('change-password-error');
    if (!alert) return;
    alert.textContent = message || tr('auth.changePasswordFailed');
    alert.hidden = !message;
  }

  function clearChangePasswordFields() {
    for (const id of ['current-password', 'new-password', 'confirm-new-password']) {
      const input = byId(id);
      if (input) input.value = '';
    }
    showChangePasswordError('');
  }

  function syncRememberedPassword(nextPassword) {
    if (!currentUser?.username) return;
    try {
      const saved = JSON.parse(localStorage.getItem(rememberedLoginKey) || 'null');
      if (!saved || typeof saved.username !== 'string') return;
      if (saved.username.trim().toLowerCase() !== currentUser.username.trim().toLowerCase()) return;
      localStorage.setItem(rememberedLoginKey, JSON.stringify({
        username: saved.username,
        password: nextPassword,
      }));
    } catch (_) {}
  }

  async function focusInput(control) {
    if (!control) return;
    await customElements.whenDefined(control.localName);
    await control.updateComplete;
    requestAnimationFrame(() => control.focus?.());
  }

  async function openChangePasswordDialog() {
    const dialog = byId('change-password-dialog');
    if (!dialog) return;
    applyChangePasswordLabels();
    clearChangePasswordFields();
    await customElements.whenDefined('ic-dialog');
    dialog.show();
    focusInput(byId('current-password'));
  }

  async function submitChangePassword(event) {
    event?.preventDefault?.();
    const submit = byId('change-password-submit');
    const currentInput = byId('current-password');
    const nextInput = byId('new-password');
    const confirmInput = byId('confirm-new-password');
    if (!submit || submit.loading || submit.disabled || !currentInput || !nextInput || !confirmInput) return;

    showChangePasswordError('');
    const currentPassword = String(currentInput.value || '');
    const nextPassword = String(nextInput.value || '');
    const confirmPassword = String(confirmInput.value || '');

    if (!currentPassword) {
      showChangePasswordError(tr('auth.currentPasswordRequired'));
      focusInput(currentInput);
      return;
    }
    if (nextPassword.length < 8) {
      showChangePasswordError(tr('auth.passwordTooShort'));
      focusInput(nextInput);
      return;
    }
    if (nextPassword !== confirmPassword) {
      showChangePasswordError(tr('auth.passwordMismatch'));
      focusInput(confirmInput);
      return;
    }
    if (nextPassword === currentPassword) {
      showChangePasswordError(tr('auth.passwordUnchanged'));
      focusInput(nextInput);
      return;
    }

    submit.loading = true;
    submit.disabled = true;
    try {
      const response = await fetch('/api/auth/password', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: nextPassword,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.detail || tr('auth.changePasswordFailed'));
      syncRememberedPassword(nextPassword);
      if (payload.user) renderAccount(payload.user, { initialize: false });
      await byId('change-password-dialog')?.hide('saved');
      clearChangePasswordFields();
      notify(tr('auth.passwordChanged'), 'success');
    } catch (error) {
      showChangePasswordError(error?.message || tr('auth.changePasswordFailed'));
    } finally {
      submit.loading = false;
      submit.disabled = false;
    }
  }

  function roleLabel(user) {
    return roleKeys[user?.role] ? tr(roleKeys[user.role]) : (user?.role || '');
  }

  function applyRoleGate(user) {
    const admin = user.role === 'admin';
    const settingsMenu = byId('settings-menu');
    if (settingsMenu) settingsMenu.hidden = false;
    document.querySelectorAll('.admin-settings-entry, .admin-settings-divider').forEach(element => {
      element.hidden = !admin;
    });
    if (!admin) {
      ['frame-account-management', 'frame-model-providers', 'frame-prompt-optimization-settings'].forEach(id => {
        byId(id)?.removeAttribute('data-src');
      });
    }
  }

  function renderAccount(user, { initialize = true } = {}) {
    currentUser = user;
    window.__IC_USER = user;
    const menu = byId('account-menu');
    const name = byId('account-trigger-name');
    const role = byId('account-trigger-role');
    const trigger = byId('account-menu-trigger');
    window.InfiniteCanvasAccountAvatar?.apply?.(
      byId('account-trigger-avatar'),
      user,
    );
    window.InfiniteCanvasAccountAvatar?.apply?.(
      byId('account-menu-avatar'),
      user,
    );
    if (name) name.textContent = user.display_name || user.username;
    if (role) role.textContent = roleLabel(user);
    if (trigger) trigger.setAttribute('aria-label', `${user.display_name || user.username} · ${roleLabel(user)}`);
    if (menu) menu.hidden = false;
    applyRoleGate(user);
    if (initialize) {
      window.initializeStudioForUser?.(user);
      window.dispatchEvent(new CustomEvent('studio-user-ready', {detail: {user}}));
    }
  }

  function notify(message, tone = 'danger') {
    const emit = () => customElements.get('ic-toast')?.notify(String(message || ''), { tone });
    if (customElements.get('ic-toast')?.notify) emit();
    else customElements.whenDefined('ic-toast').then(emit);
  }

  async function randomizeAvatar(event) {
    event?.stopPropagation?.();
    const button = byId('account-random-avatar');
    if (!button || button.loading || button.disabled) return;
    button.loading = true;
    button.disabled = true;
    try {
      const response = await fetch('/api/auth/avatar/random', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Accept': 'application/json' },
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.user) throw new Error(payload.detail || tr('auth.randomAvatarFailed'));
      renderAccount(payload.user, { initialize: false });
      window.InfiniteCanvasAccountAvatar?.publish?.(payload.user);
      window.dispatchEvent(new CustomEvent('studio-user-avatar-changed', { detail: { user: payload.user } }));
    } catch (error) {
      notify(error?.message || tr('auth.randomAvatarFailed'));
    } finally {
      button.loading = false;
      button.disabled = false;
    }
  }

  async function logout() {
    const action = byId('account-logout');
    action?.setAttribute('disabled', '');
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
    window.location.replace('/login');
  }

  byId('account-change-password')?.addEventListener('ic-select', openChangePasswordDialog);
  byId('account-logout')?.addEventListener('ic-select', logout);
  byId('account-random-avatar')?.addEventListener('click', randomizeAvatar);
  byId('change-password-form')?.addEventListener('submit', submitChangePassword);
  byId('change-password-submit')?.addEventListener('click', submitChangePassword);
  byId('change-password-cancel')?.addEventListener('click', () => byId('change-password-dialog')?.hide('cancel'));
  byId('change-password-dialog')?.addEventListener('ic-after-hide', clearChangePasswordFields);
  for (const id of ['current-password', 'new-password', 'confirm-new-password']) {
    byId(id)?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') submitChangePassword(event);
    });
  }
  applyChangePasswordLabels();
  window.addEventListener('studio-lang-change', () => {
    applyChangePasswordLabels();
    if (!currentUser) return;
    const role = byId('account-trigger-role');
    const trigger = byId('account-menu-trigger');
    if (role) role.textContent = roleLabel(currentUser);
    if (trigger) trigger.setAttribute('aria-label', `${currentUser.display_name || currentUser.username} · ${roleLabel(currentUser)}`);
  });

  window.AccountSession.start({
    endpoint: '/api/auth/me',
    ready: () => Promise.all(['ic-tooltip', 'ic-menu'].map(tag => customElements.whenDefined(tag))),
    onAuthenticated(user) {
      renderAccount(user);
      return true;
    },
    onUnauthenticated() {
      window.location.replace('/login');
      return false;
    },
  });
})();
