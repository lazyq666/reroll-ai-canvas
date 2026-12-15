/* Reroll CLI onboarding and device access. */
(() => {
    const tr = key => window.StudioI18n?.t?.(key) || key;
    const trf = (key, values) => window.StudioI18n?.format?.(key, values) || tr(key);
    const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const settings = '/api/account/agent-access';
    let dialog, state, user, mode, refreshTimer;
    let loading = false, copying = false, saving = false, revoking = '', status = '';

    async function api(path, method = 'GET', body, headers = {}) {
        const response = await fetch(path, {method, credentials: 'same-origin', cache: 'no-store',
            ...(body ? {headers: {'Content-Type': 'application/json', ...headers}, body: JSON.stringify(body)} : {})});
        if (response.status === 204) return;
        const result = await response.json();
        if (!response.ok) throw new Error(result.code || 'operationFailed');
        return result;
    }

    function origin(value) {
        if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+$/.test(value || '')) return '';
        try { return new URL(value).origin; } catch (_) { return ''; }
    }

    const browserOrigin = () => origin(window.location?.origin);
    const lanOrigins = () => (state?.lan_addresses || []).map(origin).filter(address => {
        if (!address) return false;
        const host = new URL(address).hostname.replace(/[\[\]]/g, '');
        return !['localhost', '::1', '::', '0.0.0.0'].includes(host) && !host.startsWith('127.');
    });
    const target = () => mode === 'lan'
        ? lanOrigins().find(address => address === browserOrigin()) || lanOrigins()[0]
        : browserOrigin();

    function installPlatform() {
        // A LAN prompt can be pasted on a different device, even when both URLs match.
        if (mode !== 'local') return '';
        const {userAgentData, platform, userAgent = '', maxTouchPoints} = navigator;
        const system = userAgentData?.platform || platform || userAgent;
        if (userAgentData?.mobile || /Android|iPhone|iPad|iPod|Mobile|CrOS|Chrome OS/i.test(userAgent)) return '';
        if (/\bWin(?:32|64|dows)\b/i.test(system)) return 'Windows';
        if (/\bMac(?:Intel|intosh|OS|PPC| OS)?\b/i.test(system)) return maxTouchPoints > 1 ? '' : 'macOS';
        if (/\bLinux\b/i.test(system)) return 'Linux';
        return '';
    }

    function installPrompt(url, bootstrap) {
        if (origin(url) !== url || typeof bootstrap !== 'string' || !/^[A-Za-z0-9_-]{1,2048}$/.test(bootstrap)) {
            throw new Error('invalid_bootstrap');
        }
        const script = `${url}/api/agent/installer/install`;
        const posix = `(set +x; set -o pipefail; reroll_setup=$(mktemp) && trap 'rm -f -- "$reroll_setup"' EXIT && curl -q -fsS --noproxy '*' --globoff --proto '=http,https' --output "$reroll_setup" -- '${script}.sh' && printf '%s\\n' '${bootstrap}' | bash "$reroll_setup" --bootstrap-stdin --with-mcp) && export PATH="$HOME/.local/bin:$PATH"`;
        const windows = `& { $ErrorActionPreference='Stop'; $script=curl.exe -q -fsS --noproxy '*' --globoff --proto '=http,https' -- '${script}.ps1'; if ($LASTEXITCODE -ne 0) { throw 'Reroll installer download failed.' }; '${bootstrap}' | & ([ScriptBlock]::Create(($script -join "` + '`n' + `"))) -BootstrapStdin -WithMcp }`;
        const platform = installPlatform();
        const commands = [
            platform !== 'Windows' && `${platform || 'macOS / Linux'} (Bash / Zsh)\n${posix}`,
            (!platform || platform === 'Windows') && `Windows (PowerShell)\n${windows}`,
        ].filter(Boolean).join('\n\n');
        return trf('agent.onboarding.prompt', {url, commands});
    }

    async function copyPrompt() {
        const url = target();
        if (!url || !state?.enabled || copying || saving) return;
        copying = true;
        status = '';
        const prompt = api('/api/account/agent-bootstrap', 'POST', {target: url},
            {'X-Reroll-Intent': 'agent-bootstrap'}).then(result => installPrompt(url, result.bootstrap));
        // Start the clipboard write inside the click gesture, while the server signs the grant.
        let write;
        try {
            if (navigator.clipboard?.write && typeof ClipboardItem === 'function') {
                write = navigator.clipboard.write([new ClipboardItem({
                    'text/plain': prompt.then(value => new Blob([value], {type: 'text/plain'})),
                })]).then(() => true, () => false);
            }
        } catch (_) {}
        render();
        try {
            const value = await prompt;
            if (!dialog.open || url !== target()) return;
            const copied = await write || await copyFallback(value);
            status = copied ? 'agent.onboarding.copied' : 'agent.onboarding.copyFailed';
        } catch (error) {
            status = error.message === 'token_limit' ? 'agent.cli.token_limit' : 'agent.error';
        } finally {
            copying = false;
            render();
        }
    }

    async function copyFallback(value) {
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(value);
                return true;
            }
        } catch (_) {}
        // On a LAN over HTTP, Chromium exposes only the selection-based clipboard API.
        const selection = document.createElement('textarea');
        selection.className = 'cli-update-clipboard-selection';
        selection.value = value;
        selection.readOnly = true;
        const focused = document.activeElement;
        dialog.append(selection);
        try {
            selection.focus();
            selection.select();
            return document.execCommand('copy');
        } catch (_) { return false; }
        finally {
            selection.remove();
            focused?.focus?.({preventScroll: true});
        }
    }

    function renderDevices() {
        const devices = (state.tokens || []).map(device => {
            const lastUsed = device.last_used_at
                ? new Date(device.last_used_at * 1000).toLocaleString(document.documentElement.lang || undefined)
                : tr('agent.devices.neverUsed');
            return `<li class="agent-settings-row">
                <div><strong>${esc(device.name)}</strong><p class="preferences-note">${esc(trf('agent.devices.lastUsed', {time: lastUsed}))}</p></div>
                <ic-button data-action="revoke" data-id="${esc(device.id)}" ${revoking ? 'disabled' : ''}>${esc(tr('agent.devices.revoke'))}</ic-button>
            </li>`;
        }).join('');
        return `<section class="preferences-section">
            <h3>${esc(tr('agent.devices.title'))}</h3>
            ${devices ? `<ul class="agent-device-list">${devices}</ul>` : `<p class="preferences-note">${esc(tr('agent.devices.empty'))}</p>`}
        </section>`;
    }

    function render() {
        const url = target();
        dialog.label = tr('agent.title');
        dialog.innerHTML = `<div class="preferences-body">
            ${state ? `<section class="preferences-section">
                <div class="agent-settings-row"><span id="agent-enabled-label">${esc(tr('agent.enabled'))}</span>
                    <ic-switch id="agent-enabled" label="${esc(tr('agent.enabled'))}" aria-labelledby="agent-enabled-label" ${state.enabled ? 'checked' : ''} ${user?.role !== 'admin' || saving || copying ? 'disabled' : ''}></ic-switch>
                </div>
                <div class="agent-settings-row">
                    <ic-tabs id="agent-install-mode" label="${esc(tr('agent.onboarding.mode'))}" value="${mode || 'local'}" size="small" orientation="horizontal" activation="automatic" data-legal-combination="horizontal-automatic-label">
                        <button type="button" data-value="local" ${copying ? 'disabled' : ''}>${esc(tr('agent.onboarding.local'))}</button>
                        <button type="button" data-value="lan" ${copying ? 'disabled' : ''}>${esc(tr('agent.onboarding.lan'))}</button>
                    </ic-tabs>
                    ${url ? `<code class="agent-address">${esc(url)}</code>` : ''}
                </div>
                ${!url ? `<p class="preferences-note">${esc(tr('agent.onboarding.noLan'))}</p>` : ''}
                <ic-button hierarchy="primary" data-action="copy-prompt" ${url && state.enabled && !copying && !saving ? '' : 'disabled'}>${esc(tr('agent.onboarding.copy'))}</ic-button>
                <p class="preferences-note">${esc(tr(mode === 'lan' ? 'agent.onboarding.lanScope' : 'agent.onboarding.scope'))}</p>
                <p class="preferences-note" id="agent-prompt-status" role="status">${status ? esc(tr(status)) : ''}</p>
            </section>
            ${renderDevices()}` : ''}
            ${loading ? `<p role="status">${esc(tr('agent.loading'))}</p>` : ''}
            ${!state && !loading ? `<p role="status">${esc(tr(status))}</p><ic-button data-action="retry">${esc(tr('agent.retry'))}</ic-button>` : ''}
        </div>`;
    }

    async function reload() {
        if (loading) return;
        loading = true;
        status = '';
        render();
        try {
            const [me, result] = await Promise.all([api('/api/auth/me'), api(settings)]);
            user = me.user;
            state = result;
            mode ??= lanOrigins().includes(browserOrigin()) ? 'lan' : 'local';
        } catch (_) { status = 'agent.error'; }
        finally { loading = false; render(); }
    }

    async function refreshDevices() {
        if (!dialog.open || loading || !state || saving || revoking || copying) return;
        const previous = state;
        try {
            const current = await api(settings);
            if (state !== previous || saving || revoking || copying) return;
            if (current.enabled !== state.enabled || JSON.stringify(current.tokens) !== JSON.stringify(state.tokens)) {
                state = current;
                render();
            }
        } catch (_) {}
    }

    window.openAgentAccess = async () => {
        if (!dialog) {
            dialog = document.createElement('ic-dialog');
            dialog.id = 'agent-access-dialog';
            dialog.className = 'preferences-dialog';
            dialog.setAttribute('size', 'medium');
            dialog.addEventListener('click', async event => {
                const button = event.target.closest('[data-action]');
                if (button?.dataset.action === 'copy-prompt') return copyPrompt();
                if (button?.dataset.action === 'retry') return reload();
                if (button?.dataset.action !== 'revoke' || revoking) return;
                const id = button.dataset.id;
                if (!state?.tokens?.some(device => device.id === id)) return;
                revoking = id;
                status = '';
                render();
                try {
                    await api(`/api/account/agent-tokens/${encodeURIComponent(id)}`, 'DELETE');
                    state = {...state, tokens: state.tokens.filter(device => device.id !== id)};
                    status = 'agent.devices.revoked';
                } catch (_) { status = 'agent.error'; }
                finally { revoking = ''; render(); }
            });
            dialog.addEventListener('change', async event => {
                if (event.target.id !== 'agent-enabled' || !state || user?.role !== 'admin' || saving || copying) return;
                const enabled = event.target.checked;
                if (enabled === state.enabled) return;
                saving = true;
                status = '';
                render();
                try {
                    await api(settings, 'PATCH', {enabled});
                    state = {...state, enabled};
                } catch (_) { status = 'agent.saveFailed'; }
                finally { saving = false; render(); }
            });
            dialog.addEventListener('ic-change', event => {
                const value = event.detail?.value;
                if (!copying && event.target.id === 'agent-install-mode' && (value === 'lan' || value === 'local') && mode !== value) {
                    mode = value;
                    status = '';
                    render();
                    dialog.querySelector(`#agent-install-mode [data-value="${value}"]`)?.focus();
                }
            });
            dialog.addEventListener('ic-after-hide', () => { clearInterval(refreshTimer); status = ''; });
            document.body.appendChild(dialog);
        }
        render();
        await customElements.whenDefined('ic-dialog');
        await dialog.show();
        await reload();
        clearInterval(refreshTimer);
        if (dialog.open) refreshTimer = setInterval(refreshDevices, 3000);
    };
    window.addEventListener('studio-lang-change', () => { if (dialog?.open) render(); });
})();
