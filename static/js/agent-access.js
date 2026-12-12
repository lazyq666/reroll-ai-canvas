/* Reroll CLI onboarding and account preferences. */
(() => {
    const tr = key => window.StudioI18n?.t?.(key) || key;
    const trf = (key, values) => window.StudioI18n?.format?.(key, values) || tr(key);
    const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    let dialog, state, user, mode, lanAddress = '', loading = false, loadError = false;
    let code = '', codeTimer, issuing = false, pairStatus = '', promptStatus = '', recovery = '';
    let invitationExpires = 0, deviceCode = '', deciding = false;
    let pending = {}, saving = false, saveError = false, invalidNumber = false, revision = 0;

    async function api(path, method = 'GET', body) {
        const response = await fetch(path, {method, credentials:'same-origin', cache:'no-store',
            ...(body ? {headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)} : {})});
        const result = await response.json();
        if (!response.ok) throw new Error(result.code || 'operationFailed');
        return result;
    }

    function origin(value) {
        if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+$/.test(value || '')) return '';
        try { return new URL(value).origin; } catch (_) { return ''; }
    }

    function lanAddresses() {
        return (state?.lan_addresses || []).map(origin).filter(value => {
            if (!value) return false;
            const host = new URL(value).hostname.replace(/[\[\]]/g, '');
            return host !== 'localhost' && host !== '::1' && host !== '::' && host !== '0.0.0.0' && !host.startsWith('127.');
        });
    }

    const browserOrigin = () => origin(window.location?.origin);
    const target = () => mode === 'lan' ? lanAddress : browserOrigin();
    function installerCommands(url) {
        const script = `${url}/api/agent/installer/install`;
        return [
            ['macOS / Linux (Bash / Zsh)', `(set -o pipefail && curl -fsSL ${script}.sh | bash) && export PATH="$HOME/.local/bin:$PATH"`],
            ['Windows PowerShell', `irm ${script}.ps1 | iex`],
            ['Windows CMD', `curl.exe -fsSLO ${script}.bat && install.bat`],
        ];
    }

    function installPrompt(url) {
        const commands = installerCommands(url).map(([system, command]) => `${system}\n${command}`).join('\n\n');
        return trf('agent.onboarding.prompt', {url, commands});
    }

    async function copyText(text) {
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(text);
                return true;
            }
        } catch (_) {}
        const selection = document.createElement('textarea');
        selection.className = 'cli-update-clipboard-selection';
        selection.value = text;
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

    function renderInstall() {
        const url = target();
        const advanced = dialog.querySelector('#agent-manual')?.open;
        const addresses = lanAddresses();
        return `<section class="preferences-section">
            <div class="agent-settings-row">
                <ic-tabs id="agent-install-mode" label="${esc(tr('agent.onboarding.mode'))}" value="${mode || 'local'}" size="small" orientation="horizontal" activation="automatic" data-legal-combination="horizontal-automatic-label">
                    <button type="button" data-value="local">${esc(tr('agent.onboarding.local'))}</button>
                    <button type="button" data-value="lan">${esc(tr('agent.onboarding.lan'))}</button>
                </ic-tabs>
                ${url ? `<code class="agent-address">${esc(url)}</code>` : ''}
            </div>
            ${mode === 'lan' && !url ? `<ic-alert tone="warning">${esc(tr('agent.onboarding.noLan'))}</ic-alert>` : ''}
            <div class="agent-onboarding-actions">
                <ic-button hierarchy="primary" data-action="copy-prompt" ${url ? '' : 'disabled'}>${esc(tr('agent.onboarding.copy'))}</ic-button>
                <ic-button data-action="pair-code" ${state.enabled && !loading && !issuing && !deciding ? '' : 'disabled'}>${esc(tr('agent.onboarding.pairCode'))}</ic-button>
            </div>
            ${!state.enabled ? `<p class="preferences-note">${esc(tr(user?.role === 'admin' ? 'agent.onboarding.adminEnable' : 'agent.disabled'))}</p>` : ''}
            ${code ? `<div class="agent-settings-row"><code class="agent-address">${esc(code)}</code><ic-button data-action="copy-code">${esc(tr('agent.onboarding.copyCode'))}</ic-button></div><p class="preferences-note">${esc(tr('agent.onboarding.codeHint'))}</p>` : ''}
            ${state.enabled && invitationExpires ? `
                <ic-input id="agent-device-code" name="agent-device-code" label="${esc(tr('agent.onboarding.deviceCode'))}" autocomplete="off" spellcheck="false" ${deciding ? 'disabled' : ''}></ic-input>
                <div class="agent-onboarding-actions">
                    <ic-button hierarchy="primary" data-action="approve-device" ${deciding || issuing || loading ? 'disabled' : ''}>${esc(tr('agent.onboarding.approveDevice'))}</ic-button>
                    <ic-button data-action="deny-device" ${deciding || issuing || loading ? 'disabled' : ''}>${esc(tr('agent.onboarding.denyDevice'))}</ic-button>
                </div>` : ''}
            <span id="agent-pair-status" role="status">${pairStatus ? esc(tr(pairStatus)) : ''}</span>
            <span id="agent-prompt-status" role="status">${promptStatus ? esc(tr(promptStatus)) : ''}</span>
            ${recovery && url ? `<ic-textarea id="agent-prompt-recovery" name="agent-prompt-recovery" readonly rows="5" label="${esc(tr('agent.onboarding.copy'))}"></ic-textarea>` : ''}
            ${url ? `<details id="agent-manual" ${advanced ? 'open' : ''}>
                <summary>${esc(tr('agent.onboarding.manual'))}</summary>
                ${mode === 'lan' && addresses.length > 1 ? `<p>${esc(tr('agent.onboarding.alternate'))}</p><div class="agent-onboarding-actions">${addresses.filter(address => address !== url).map(address => `<ic-button data-action="lan-address" data-address="${esc(address)}">${esc(address)}</ic-button>`).join('')}</div>` : ''}
                <p class="preferences-note">${esc(tr('agent.onboarding.python'))}</p>
                ${installerCommands(url).map(([system, command]) => `<p>${esc(system)}</p><pre><code>${esc(command)}</code></pre>`).join('')}
                <p class="preferences-note">${esc(tr('agent.onboarding.verify'))}</p><pre><code>${esc(`reroll doctor --target ${url}\nreroll login --target ${url}`)}</code></pre>
            </details>` : ''}
        </section>`;
    }

    function render() {
        if (!dialog) return;
        invalidNumber = false;
        dialog.label = tr('agent.title');
        dialog.innerHTML = `<div class="preferences-body">
            ${state ? `${renderInstall()}
            <section class="preferences-section">
            <h3>${esc(tr('agent.settings'))}</h3>
            ${user?.role==='admin' ? `<div class="agent-settings-row"><div class="agent-settings-copy"><span id="agent-enabled-label">${esc(tr('agent.enabled'))}</span><p class="preferences-note">${esc(tr('agent.enabledHint'))}</p></div><ic-switch id="agent-enabled" label="${esc(tr('agent.enabled'))}" aria-labelledby="agent-enabled-label" ${state.enabled?'checked':''}></ic-switch></div>` : ''}
            <div class="agent-settings-row"><span id="agent-concurrency-label">${esc(tr('agent.concurrency'))}</span><ic-number-input id="agent-concurrency" name="agent-concurrency" label="${esc(tr('agent.concurrency'))}" label-hidden aria-labelledby="agent-concurrency-label" min="1" max="8" value="${state.concurrency}"></ic-number-input></div>
            <div class="agent-settings-row"><span id="agent-confirmation-label">${esc(tr('agent.confirmation'))}</span><ic-switch id="agent-confirmation" label="${esc(tr('agent.confirmation'))}" aria-labelledby="agent-confirmation-label" ${state.confirmation?'checked':''}></ic-switch></div>
            <div id="agent-save-status" aria-live="polite"></div>
            </section>` : ''}
            ${loading ? `<p role="status">${esc(tr('agent.loading'))}</p>` : ''}
            ${loadError ? `<ic-alert tone="danger">${esc(tr('agent.error'))}</ic-alert><ic-button data-action="retry">${esc(tr('agent.retry'))}</ic-button>` : ''}
        </div>`;
        const textarea = dialog.querySelector('#agent-prompt-recovery');
        if (textarea) textarea.value = installPrompt(target());
        const device = dialog.querySelector('#agent-device-code');
        if (device) device.value = deviceCode;
        renderSaveStatus();
    }

    function watchInvitation(expiresAt = 0) {
        clearTimeout(codeTimer);
        invitationExpires = expiresAt;
        if (!expiresAt) {
            code = ''; deviceCode = '';
            return;
        }
        codeTimer = setTimeout(() => {
            watchInvitation();
            render();
        }, Math.max(0, expiresAt * 1000 - Date.now()));
    }

    async function issueCode() {
        if (loading || issuing || deciding || !state?.enabled) return;
        issuing = true;
        watchInvitation(); pairStatus = '';
        render();
        try {
            const issued = await api('/api/account/agent-pairings/code', 'POST');
            if (!dialog.open) return;
            code = issued.code;
            watchInvitation(issued.expires_at);
        } catch (error) {
            pairStatus = error.message === 'agent_access_disabled' ? 'agent.disabled' : 'agent.error';
        } finally { issuing = false; render(); }
    }

    async function decideDevice(approve) {
        if (loading || deciding || issuing || !invitationExpires || !state?.enabled) return;
        deviceCode = dialog.querySelector('#agent-device-code')?.value?.trim() || '';
        if (!deviceCode) {
            pairStatus = 'agent.onboarding.deviceUnavailable';
            render();
            return;
        }
        deciding = true; pairStatus = '';
        render();
        try {
            await api('/api/account/agent-pairings/decision', 'POST', {device_code: deviceCode, approve});
            deviceCode = '';
            if (approve) watchInvitation();
            pairStatus = approve ? 'agent.onboarding.deviceApproved' : 'agent.onboarding.deviceDenied';
        } catch (error) {
            const messages = {
                pairing_device_invalid: 'agent.onboarding.deviceUnavailable',
                pairing_device_unavailable: 'agent.onboarding.deviceUnavailable',
                pairing_closed: 'agent.onboarding.deviceUnavailable',
                agent_access_disabled: 'agent.disabled',
                token_limit: 'agent.cli.token_limit',
            };
            pairStatus = messages[error.message] || 'agent.error';
        } finally { deciding = false; render(); }
    }
    function renderSaveStatus() {
        const status = dialog?.querySelector('#agent-save-status');
        if(!status) return;
        status.innerHTML = invalidNumber ? `<ic-alert tone="danger">${esc(tr('agent.numberInvalid'))}</ic-alert>` : '';
        if(saveError) status.innerHTML += `<ic-alert tone="danger">${esc(tr('agent.saveFailed'))}</ic-alert><ic-button data-action="retry-save">${esc(tr('agent.retry'))}</ic-button>`;
        else if(saving) status.innerHTML += `<span role="status">${esc(tr('agent.saving'))}</span>`;
    }
    async function flushSettings() {
        if(saving || !Object.keys(pending).length) return;
        saving = true; saveError = false; renderSaveStatus();
        while(Object.keys(pending).length) {
            const values = pending; pending = {};
            try { await api('/api/account/agent-access','PATCH',values); }
            catch(_) {
                pending = {...values,...pending}; saveError = true; break;
            }
        }
        saving = false; renderSaveStatus();
    }
    function changeSetting(event) {
        const fields = {'agent-enabled':'enabled','agent-concurrency':'concurrency','agent-confirmation':'confirmation'};
        const target = (event.composedPath?.() || [event.target]).find(el=>fields[el.id]);
        const key = fields[target?.id];
        if(!state || !key || (key==='enabled' && user?.role!=='admin')) return;
        if(event.type==='input' && key!=='concurrency') return;
        const value = key==='concurrency' ? Number(target.value) : target.checked;
        if(key==='concurrency') {
            invalidNumber = !Number.isInteger(value) || value<1 || value>8;
            renderSaveStatus();
            if(invalidNumber) { target.value = String(state.concurrency); return; }
        }
        if(state[key]===value) return;
        state[key] = value; pending[key] = value; revision++;
        if (key === 'enabled') {
            watchInvitation();
            render();
        }
        return flushSettings();
    }
    async function reload() {
        if (loading) return;
        const startedAt = revision;
        loading = true; loadError = false; render();
        try {
            const [me, result, pairings] = await Promise.all([
                api('/api/auth/me'), api('/api/account/agent-access'), api('/api/account/agent-pairings'),
            ]);
            user = me.user;
            if (startedAt === revision && !saving && !Object.keys(pending).length) state = result;
            watchInvitation(pairings.requests?.[0]?.expires_at);
            const addresses = lanAddresses();
            if (!addresses.includes(lanAddress)) lanAddress = addresses.find(value => value === browserOrigin()) || addresses[0] || '';
            mode ??= (addresses.includes(browserOrigin()) ? 'lan' : 'local');
        } catch (_) { loadError = true; }
        finally { loading = false; render(); }
    }

    function resetCopy() {
        recovery = ''; promptStatus = '';
    }

    window.openAgentAccess = async () => {
        if (!dialog) {
            dialog = document.createElement('ic-dialog'); dialog.id = 'agent-access-dialog';
            dialog.className = 'preferences-dialog'; dialog.setAttribute('size', 'medium');
            dialog.addEventListener('click', async event => {
                const element = event.target.closest('[data-action]');
                const action = element?.dataset.action;
                if (action === 'copy-prompt') {
                    const url = target();
                    if (!url) return;
                    const copied = await copyText(installPrompt(url));
                    if (target() !== url) return;
                    recovery = copied ? '' : url;
                    promptStatus = copied ? 'agent.onboarding.copied' : 'agent.onboarding.copyFailed';
                    render();
                }
                if (action === 'lan-address' && lanAddresses().includes(element.dataset.address)) {
                    lanAddress = element.dataset.address; resetCopy(); render();
                }
                if (action === 'pair-code') return issueCode();
                if (action === 'approve-device' || action === 'deny-device') return decideDevice(action === 'approve-device');
                if (action === 'copy-code' && code) {
                    const copied = await copyText(code);
                    pairStatus = copied ? 'agent.onboarding.codeCopied' : 'agent.onboarding.copyFailed';
                    render();
                }
                if (action === 'retry') return reload();
                if (action === 'retry-save') return flushSettings();
            });
            dialog.addEventListener('input', event => {
                if (event.target.id === 'agent-device-code') deviceCode = event.target.value;
            });
            dialog.addEventListener('input', changeSetting);
            dialog.addEventListener('change', changeSetting);
            dialog.addEventListener('ic-change', event => {
                const value = event.detail?.value;
                if (event.target.id === 'agent-install-mode' && (value === 'lan' || value === 'local') && mode !== value) {
                    mode = value; resetCopy(); render();
                    dialog.querySelector(`#agent-install-mode [data-value="${value}"]`)?.focus();
                }
            });
            dialog.addEventListener('ic-after-hide', () => {
                watchInvitation(); pairStatus = ''; resetCopy(); render();
            });
            document.body.appendChild(dialog);
        }
        render(); await customElements.whenDefined('ic-dialog'); await dialog.show();
        await reload();
    };
    window.addEventListener('studio-lang-change', () => { if (dialog?.open) render(); });
})();
