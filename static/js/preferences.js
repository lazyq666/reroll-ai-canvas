(function () {
    const tr = (key) => window.StudioI18n?.t?.(key) || key;
    const tf = (key, values) => window.StudioI18n?.format?.(key, values) || tr(key);
    const state = {
        open: false,
        loading: false,
        saving: false,
        active: {},
        configured: {},
        cloud: {},
        automaticHandoff: false,
        cloudBusy: false,
        cloudError: '',
        intent: "",
        selected: {},
        summary: null,
        message: "",
        error: "",
        cleanup: null,
        cleanupBusy: "",
        cleanupError: "",
        cleanupResult: null,
        autoCleanup: {
            enabled: true,
            retention_days: 30,
            min_retention_days: 1,
            max_retention_days: 365,
            check_interval_hours: 24,
            tracked_count: 0,
            tracked_bytes: 0,
            last_checked_at: null,
            last_cleaned_at: null,
            last_cleanup: null,
            last_error: "",
        },
        autoCleanupDaysDraft: "30",
        autoCleanupSaving: false,
        autoCleanupSaved: false,
        autoCleanupError: "",
    };

    function escapeHtml(value = "") {
        return String(value ?? "").replace(
            /[&<>"']/g,
            (character) =>
                ({
                    "&": "&amp;",
                    "<": "&lt;",
                    ">": "&gt;",
                    '"': "&quot;",
                    "'": "&#39;",
                })[character],
        );
    }

    async function apiJson(url, options = {}) {
        const response = await fetch(url, options);
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(data.detail || data.message || tr("preferences.operationFailed"));
        }
        return data;
    }

    function formatBytes(value) {
        let size = Math.max(0, Number(value || 0));
        const units = ["B", "KB", "MB", "GB", "TB"];
        let unit = 0;
        while (size >= 1024 && unit < units.length - 1) {
            size /= 1024;
            unit += 1;
        }
        const digits = unit === 0 || size >= 10 ? 0 : 1;
        return `${size.toFixed(digits)} ${units[unit]}`;
    }

    function formatDate(value) {
        const date = new Date(value || "");
        if (!value || Number.isNaN(date.getTime())) return tr("preferences.noRecord");
        return new Intl.DateTimeFormat(window.StudioI18n?.lang?.() === "en" ? "en-US" : "zh-CN", {
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
        }).format(date);
    }

    function actionLabel() {
        return state.intent === "move"
            ? tr("preferences.move")
            : tr("preferences.open");
    }

    function renderSummary() {
        const summary = state.summary;
        if (!summary) return "";
        const sourceRepositoryOverlap =
            summary.message_code === "workspace_source_repository_overlap";
        const summaryWarnings = sourceRepositoryOverlap
            ? [tr("preferences.workspaceSourceRepositoryOverlap")]
            : (summary.warnings || []);
        const warnings = summaryWarnings
            .map((warning) => `<li>${escapeHtml(warning)}</li>`)
            .join("");
        const typeLabel = sourceRepositoryOverlap
            ? tr("preferences.unavailableDirectory")
            : (summary.type_label || tr("preferences.workspaceDirectory"));
        if (summary.operation === "move") {
            return `
                <ic-card class="preferences-summary" label="${tr("preferences.moveConfirmation")}" tone="subtle" size="small">
                    <div class="preferences-summary-head">
                        <div>
                            <span class="preferences-eyebrow">${tr("preferences.moveConfirmation")}</span>
                            <h3 id="workspaceSummaryTitle">${tr("preferences.move")}</h3>
                        </div>
                        <ic-badge kind="status" tone="success">${tr("preferences.canContinue")}</ic-badge>
                    </div>
                    <div class="preferences-move-paths">
                        <span><b>${tr("preferences.sourceDirectory")}</b>${escapeHtml(summary.source_workspace_directory || "")}</span>
                        <span><b>${tr("preferences.targetDirectory")}</b>${escapeHtml(summary.target_workspace_directory || "")}</span>
                    </div>
                    <div class="preferences-summary-grid">
                        <div><b>${Number(summary.file_count || 0)}</b><span>${tr("preferences.fileCount")}</span></div>
                        <div><b>${escapeHtml(formatBytes(summary.total_bytes))}</b><span>${tr("preferences.totalSize")}</span></div>
                        <div><b>${Number(summary.active_generation_tasks || 0)}</b><span>${tr("preferences.activeTasks")}</span></div>
                        <div><b>${escapeHtml(summary.storage_label || tr("preferences.localStorage"))}</b><span>${tr("preferences.targetLocation")}</span></div>
                    </div>
                    <div class="preferences-warnings">
                        <b>${tr("preferences.reminders")}</b>
                        <ul>${warnings || `<li>${tr("preferences.reviewBeforeMove")}</li>`}</ul>
                    </div>
                </ic-card>
            `;
        }
        return `
            <ic-card class="preferences-summary" label="${tr("preferences.directorySummary")}" tone="subtle" size="small">
                <div class="preferences-summary-head">
                    <div>
                        <span class="preferences-eyebrow">${tr("preferences.directorySummary")}</span>
                        <h3 id="workspaceSummaryTitle">${escapeHtml(typeLabel)}</h3>
                    </div>
                    <ic-badge kind="status" tone="${summary.can_continue ? "success" : "danger"}">
                        ${summary.can_continue ? tr("preferences.canContinue") : tr("preferences.chooseAgain")}
                    </ic-badge>
                </div>
                <div class="preferences-summary-grid">
                    <div><b>${Number(summary.smart_canvas_count || 0)}</b><span>Smart Canvas</span></div>
                    <div><b>${Number(summary.managed_media_count || 0)}</b><span>${tr("preferences.media")}</span></div>
                    <div><b>${Number(summary.file_count || 0)}</b><span>${tr("preferences.fileCount")}</span></div>
                    <div><b>${escapeHtml(formatBytes(summary.total_bytes))}</b><span>${tr("preferences.size")}</span></div>
                    <div><b>${escapeHtml(formatDate(summary.recent_modified_at))}</b><span>${tr("preferences.recentlyModified")}</span></div>
                </div>
                <div class="preferences-warnings">
                    <b>${tr("preferences.reminders")}</b>
                    <ul>${warnings || `<li>${tr("preferences.reviewDirectory")}</li>`}</ul>
                </div>
            </ic-card>
        `;
    }

    function render() {
        let dialog = document.getElementById("preferencesDialog");
        if (!state.open) {
            if (dialog?.open) void dialog.hide("close").finally(() => dialog.remove());
            else dialog?.remove();
            return;
        }
        const dialogWasMissing = !dialog;
        if (!dialog) {
            dialog = document.createElement("ic-dialog");
            dialog.id = "preferencesDialog";
            dialog.className = "preferences-dialog";
            dialog.setAttribute("size", "medium");
            dialog.setAttribute("dismiss-policy", "explicit");
            dialog.addEventListener('ic-hide', event => {
                if (state.cleanupBusy || state.cloudBusy || state.autoCleanupSaving) event.preventDefault();
            });
            dialog.addEventListener("ic-after-hide", () => {
                if (state.open) closePreferencesModal();
            });
            document.body.appendChild(dialog);
        }
        dialog.setAttribute("label", tr("preferences.title"));
        const busy = state.loading || state.saving || state.cloudBusy || Boolean(state.cleanupBusy);
        const autoCleanup = state.autoCleanup || {};
        const autoDays = Number.isInteger(autoCleanup.retention_days) ? autoCleanup.retention_days : 30;
        const autoMinDays = Number.isInteger(autoCleanup.min_retention_days) ? autoCleanup.min_retention_days : 1;
        const autoMaxDays = Number.isInteger(autoCleanup.max_retention_days) ? autoCleanup.max_retention_days : 365;
        const autoControlsDisabled = busy || state.autoCleanupSaving || Boolean(state.cloud.enabled);
        const autoRuleKey = autoDays === 1 ? "preferences.autoCleanupNoteSingle" : "preferences.autoCleanupNote";
        const autoDaysDirty = String(state.autoCleanupDaysDraft ?? autoDays).trim() !== String(autoDays);
        const selectedDirectory = state.selected.workspace_directory || "";
        const confirmLabel =
            state.intent === "move"
                ? tr("preferences.confirmMove")
                : tr("preferences.confirmOpen");
        dialog.innerHTML = `
                <div slot="label" class="preferences-head">
                    <strong>${tr("preferences.title")}</strong>
                    <span>${tr("preferences.subtitle")}</span>
                </div>
                <div class="preferences-body">
                    <section class="preferences-section">
                        <h3>${tr("preferences.currentWorkspace")}</h3>
                        <div class="preferences-active-paths">
                            <span id="workspaceDirectory">${escapeHtml(state.active.workspace_directory || tr("preferences.loading"))}</span>
                        </div>
                    </section>
                    ${state.cloud.visible ? `<section class="preferences-section" aria-label="${tr('cloudStorage.title')}">
                        <h3>${tr('cloudStorage.title')}</h3>
                        <ic-switch data-cloud-storage label="${tr('cloudStorage.enable')}" ${state.cloud.enabled ? 'checked' : ''} ${busy || (!state.cloud.enabled && !state.cloud.prepared) ? 'disabled' : ''}></ic-switch>
                        <p class="preferences-note">${tr('cloudStorage.note')}</p>
                        <p class="preferences-note">${tr('cloudStorage.rotation')}</p>
                        <p class="preferences-note">${tr(state.cloud.enabled ? 'cloudStorage.localExport' : 'cloudStorage.prepareFirst')}</p>
                        <div role="status" aria-live="polite">
                            <p>${tr('cloudStorage.' + (state.cloudBusy ? 'switching' : (state.cloud.enabled ? (['connected', 'reconnecting'].includes(state.cloud.status) ? state.cloud.status : 'unavailable') : 'local')))}</p>
                            ${state.cloudError ? `<ic-alert tone="danger">${tr('cloudStorage.' + state.cloudError)}</ic-alert>` : ''}
                        </div>
                    </section>` : ''}
                    <section class="preferences-section" aria-label="${tr('preferences.cleanupTitle')}">
                        <h3>${tr('preferences.cleanupTitle')}</h3>
                        <p class="preferences-note">${tr('preferences.cleanupNote')}</p>
                        ${state.cloud.enabled ? `<p class="preferences-note">${tr('cloudStorage.cleanupDisabled')}</p>` : ''}
                        <div class="preferences-auto-cleanup">
                            <div class="preferences-setting-row">
                                <div class="preferences-setting-copy">
                                    <span id="autoCleanupEnableLabel" class="preferences-setting-label">${tr('preferences.autoCleanupEnable')}</span>
                                    <p class="preferences-note">${tf(autoRuleKey, { days: autoDays })}</p>
                                </div>
                                <ic-switch data-cleanup-auto-enabled label="${tr('preferences.autoCleanupEnable')}" aria-labelledby="autoCleanupEnableLabel" ${autoCleanup.enabled ? 'checked' : ''} ${autoControlsDisabled ? 'disabled' : ''}></ic-switch>
                            </div>
                            <div class="preferences-setting-row">
                                <div class="preferences-setting-copy">
                                    <span id="autoCleanupDaysLabel" class="preferences-setting-label">${tr('preferences.autoCleanupDaysLabel')}</span>
                                    <p class="preferences-note">${tf('preferences.autoCleanupDaysHint', { min: autoMinDays, max: autoMaxDays })}</p>
                                </div>
                                <div class="preferences-setting-controls">
                                    <ic-number-input data-cleanup-auto-days name="auto_cleanup_retention_days" label="${tr('preferences.autoCleanupDaysLabel')}" label-hidden aria-labelledby="autoCleanupDaysLabel" min="${autoMinDays}" max="${autoMaxDays}" step="1" value="${autoDays}" ${autoControlsDisabled || !autoCleanup.enabled ? 'disabled' : ''}></ic-number-input>
                                    <ic-button type="button" hierarchy="secondary" data-cleanup-auto-save ${autoControlsDisabled || !autoCleanup.enabled || !autoDaysDirty ? 'disabled' : ''}>${tr('preferences.autoCleanupSave')}</ic-button>
                                </div>
                            </div>
                            <div class="preferences-auto-cleanup-status" role="status" aria-live="polite">
                                ${state.autoCleanupSaving ? `<p class="preferences-note">${tr('preferences.autoCleanupSaving')}</p>` : ''}
                                ${!state.autoCleanupSaving && state.autoCleanupSaved ? `<p class="preferences-note">${tr('preferences.autoCleanupSaved')}</p>` : ''}
                                ${state.autoCleanupError ? `<ic-alert tone="danger">${escapeHtml(state.autoCleanupError)}</ic-alert>` : ''}
                                ${!state.cloud.enabled && autoCleanup.enabled ? `
                                    <p class="preferences-note">${autoCleanup.last_checked_at ? tf('preferences.autoCleanupLastChecked', { time: formatDate(autoCleanup.last_checked_at) }) : tr('preferences.autoCleanupNotChecked')}</p>
                                    ${autoCleanup.tracked_count ? `<p class="preferences-note">${tf('preferences.autoCleanupTracked', { count: autoCleanup.tracked_count, size: formatBytes(autoCleanup.tracked_bytes) })}</p>` : ''}
                                    ${autoCleanup.last_cleanup?.file_count ? `<p class="preferences-note">${tf('preferences.autoCleanupLastCleaned', { time: formatDate(autoCleanup.last_cleaned_at), count: autoCleanup.last_cleanup.file_count, size: formatBytes(autoCleanup.last_cleanup.total_bytes) })}</p>` : ''}
                                    ${autoCleanup.last_error === 'unreadable' ? `<ic-alert tone="warning">${tr('preferences.autoCleanupErrorUnreadable')}</ic-alert>` : ''}
                                ` : ''}
                            </div>
                        </div>
                        <div role="status" aria-live="polite">
                            ${state.cleanupBusy ? `<p>${tr('preferences.cleanup' + state.cleanupBusy)}</p>` : ''}
                            ${state.cleanup && !state.cleanupBusy ? `<p>${state.cleanup.file_count
                                ? tf('preferences.cleanupSummary', {count:state.cleanup.file_count, size:formatBytes(state.cleanup.total_bytes)})
                                : tr('preferences.cleanupEmpty')}</p>` : ''}
                            ${state.cleanupResult ? `<p>${tf('preferences.cleanupDone', {count:state.cleanupResult.file_count, size:formatBytes(state.cleanupResult.total_bytes)})}</p>
                                ${state.cleanupResult.skipped_count || state.cleanupResult.failed_count ? `<p>${tf('preferences.cleanupRemaining', {count:state.cleanupResult.skipped_count + state.cleanupResult.failed_count})}</p>` : ''}` : ''}
                            ${state.cleanupError ? `<ic-alert tone="danger">${tr('preferences.' + state.cleanupError)}</ic-alert>` : ''}
                        </div>
                        <ic-toolbar appearance="plain" label="${tr('preferences.cleanupTitle')}">
                            <ic-button hierarchy="secondary" data-cleanup-scan ${busy || state.cloud.enabled ? 'disabled' : ''}>${tr('preferences.cleanupScan')}</ic-button>
                            ${state.cleanup?.file_count ? `<ic-button hierarchy="primary" data-cleanup-confirm ${busy ? 'disabled' : ''}>${tr('preferences.cleanupConfirm')}</ic-button>` : ''}
                        </ic-toolbar>
                    </section>
                    <section class="preferences-section preferences-operation-section">
                        <h3>${tr('handoff.title')}</h3>
                        <p class="preferences-note">${tr('handoff.intro')}</p>
                        <ic-button hierarchy="secondary" data-workspace-handoff ${busy || state.cloud.enabled ? 'disabled' : ''}>${tr(state.automaticHandoff ? 'handoff.closeServer' : 'handoff.close')}</ic-button>
                        <h3>${tr("preferences.chooseAction")}</h3>
                        <p class="preferences-note">${tr("preferences.inspectNote")}</p>
                        <ic-toolbar class="preferences-intents" label="${tr("preferences.chooseAction")}" appearance="plain">
                            <ic-button type="button" hierarchy="secondary" toggle data-preferences-intent="open" ${state.intent === "open" ? "pressed" : ""} ${busy ? "disabled" : ""}>
                                ${tr("preferences.open")}
                            </ic-button>
                            <ic-button type="button" hierarchy="secondary" toggle data-preferences-intent="move" ${state.intent === "move" ? "pressed" : ""} ${busy ? "disabled" : ""}>
                                ${tr("preferences.move")}
                            </ic-button>
                        </ic-toolbar>
                        ${
                            state.intent
                                ? `
                                    <div class="preferences-selection">
                                        <ic-button type="button" hierarchy="secondary" data-preferences-choose ${busy ? "disabled" : ""}>
                                            ${tf("preferences.chooseForAction", { action:actionLabel() })}
                                        </ic-button>
                                        ${
                                            selectedDirectory
                                                ? `<span><b>${tr("preferences.selectedDirectory")}</b>${escapeHtml(selectedDirectory)}</span>`
                                                : `<span>${tr("preferences.pickerLocation")}</span>`
                                        }
                                    </div>
                                `
                                : ""
                        }
                        ${renderSummary()}
                        ${state.error ? `<ic-alert class="preferences-message" tone="danger">${escapeHtml(state.error.startsWith('handoff.') ? tr(state.error) : state.error)}</ic-alert>` : ""}
                        ${state.message ? `<ic-alert class="preferences-message" tone="info">${escapeHtml(state.message)}</ic-alert>` : ""}
                    </section>
                </div>
                <ic-button slot="footer" hierarchy="secondary" type="button" data-preferences-close ${state.cleanupBusy || state.cloudBusy || state.autoCleanupSaving ? 'disabled' : ''}>${state.summary ? tr("preferences.exitNoChanges") : tr("common.close")}</ic-button>
                    ${
                        state.summary
                            ? `<ic-button slot="footer" hierarchy="primary" type="button" data-preferences-confirm ${busy || !state.summary.can_continue ? "disabled" : ""}>${confirmLabel}</ic-button>`
                            : ""
                    }
        `;
        if (dialogWasMissing) {
            customElements.whenDefined("ic-dialog").then(() => {
                if (state.open && !dialog.open) void dialog.show();
            });
        }
    }

    function applyAutoCleanupState(data) {
        if (!data || typeof data !== "object") return;
        state.autoCleanup = {
            ...state.autoCleanup,
            ...data,
        };
        state.autoCleanupDaysDraft = String(state.autoCleanup.retention_days ?? 30);
    }

    async function loadPreferences() {
        state.loading = true;
        state.error = "";
        render();
        try {
            const data = await apiJson("/api/workspace-storage-settings");
            state.active = data.active || {};
            state.configured = data.configured || {};
            state.cloud = data.cloud_records || {};
            state.automaticHandoff = Boolean(data.automatic_handoff);
            applyAutoCleanupState(data.auto_cleanup);
        } catch (error) {
            state.error = error.message || tr("preferences.readFailed");
        } finally {
            state.loading = false;
            render();
        }
    }

    function parseAutoCleanupDays(rawValue) {
        const min = Number.isInteger(state.autoCleanup?.min_retention_days) ? state.autoCleanup.min_retention_days : 1;
        const max = Number.isInteger(state.autoCleanup?.max_retention_days) ? state.autoCleanup.max_retention_days : 365;
        const text = String(rawValue ?? "").trim();
        if (!/^\d+$/.test(text)) return null;
        const parsed = Number(text);
        if (!Number.isInteger(parsed) || parsed < min || parsed > max) return null;
        return parsed;
    }

    function syncAutoCleanupSaveButton() {
        const button = document.querySelector("[data-cleanup-auto-save]");
        if (!button) return;
        const busy = state.loading || state.saving || state.cloudBusy || Boolean(state.cleanupBusy) || state.autoCleanupSaving || Boolean(state.cloud.enabled);
        const savedDays = Number.isInteger(state.autoCleanup?.retention_days) ? state.autoCleanup.retention_days : 30;
        const dirty = String(state.autoCleanupDaysDraft ?? savedDays).trim() !== String(savedDays);
        button.disabled = busy || !state.autoCleanup?.enabled || !dirty;
    }

    async function saveAutoCleanupSettings({ enabled, retentionDays }) {
        if (state.autoCleanupSaving || state.loading || state.saving || state.cloudBusy || state.cleanupBusy || state.cloud.enabled) {
            return;
        }
        const min = Number.isInteger(state.autoCleanup?.min_retention_days) ? state.autoCleanup.min_retention_days : 1;
        const max = Number.isInteger(state.autoCleanup?.max_retention_days) ? state.autoCleanup.max_retention_days : 365;
        const parsedDays = parseAutoCleanupDays(retentionDays);
        if (parsedDays === null) {
            state.autoCleanupSaved = false;
            state.autoCleanupError = tf("preferences.autoCleanupInvalidDays", { min, max });
            state.autoCleanupDaysDraft = String(state.autoCleanup?.retention_days ?? 30);
            render();
            return;
        }
        state.autoCleanupSaving = true;
        state.autoCleanupSaved = false;
        state.autoCleanupError = "";
        render();
        try {
            const response = await fetch("/api/workspace-storage-settings/cleanup/auto", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    enabled: Boolean(enabled),
                    retention_days: parsedDays,
                }),
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
                const code = data.detail?.code;
                if (code === "media_cleanup_invalid_days" || response.status === 422) {
                    state.autoCleanupError = tf("preferences.autoCleanupInvalidDays", { min, max });
                } else {
                    state.autoCleanupError = tr("preferences.autoCleanupSaveFailed");
                }
            } else {
                applyAutoCleanupState(data.auto_cleanup);
                state.autoCleanupSaved = true;
            }
        } catch (_) {
            state.autoCleanupError = tr("preferences.autoCleanupSaveFailed");
        } finally {
            state.autoCleanupSaving = false;
            render();
        }
    }

    async function cleanupMedia(confirm = false) {
        if (state.cleanupBusy || state.loading || state.saving || state.cloudBusy || state.cloud.enabled) return;
        const scanId = state.cleanup?.scan_id;
        if (confirm && !scanId) return;
        state.cleanupBusy = confirm ? 'Cleaning' : 'Scanning';
        state.cleanupError = '';
        state.cleanupResult = null;
        state.cleanup = null;
        render();
        try {
            const response = await fetch('/api/workspace-storage-settings/cleanup/' + (confirm ? 'confirm' : 'scan'), {
                method:'POST',
                headers:{'Content-Type':'application/json'},
                body:JSON.stringify(confirm ? {scan_id:scanId} : {}),
            });
            const data = await response.json();
            if (!response.ok) {
                const errors = {
                    media_cleanup_busy:'cleanupBusy',
                    media_cleanup_expired:'cleanupExpired',
                    media_cleanup_unreadable:'cleanupUnreadable',
                };
                state.cleanupError = errors[data.detail?.code] || 'cleanupFailed';
            } else if (confirm) {
                state.cleanupResult = data;
                if (data.auto_cleanup) applyAutoCleanupState(data.auto_cleanup);
            } else {
                state.cleanup = data;
            }
        } catch (_) {
            state.cleanupError = 'cleanupFailed';
        } finally {
            state.cleanupBusy = '';
            render();
            const nextAction = document.querySelector('[data-cleanup-confirm]') || document.querySelector('[data-cleanup-scan]');
            if (nextAction) {
                await customElements.whenDefined('ic-button');
                await nextAction.updateComplete;
                if (nextAction.isConnected) nextAction.focus();
            }
        }
    }

    function chooseIntent(intent) {
        state.intent = intent === "move" ? "move" : "open";
        state.selected = {};
        state.summary = null;
        state.message = "";
        state.error = "";
        render();
    }

    async function chooseDirectory() {
        if (!state.intent) {
            state.error = tr("preferences.chooseActionFirst");
            render();
            return;
        }
        state.loading = true;
        state.error = "";
        state.summary = null;
        state.message = tr("preferences.openingPicker");
        render();
        try {
            const selected = await apiJson(
                "/api/workspace-storage-settings/select-directory",
                { method: "POST" },
            );
            const workspaceDirectory = selected.workspace_directory || "";
            state.selected = { workspace_directory: workspaceDirectory };
            state.message = tr("preferences.readingSummary");
            render();
            state.summary = await apiJson(
                state.intent === "move"
                    ? "/api/workspace-storage-settings/plan-move"
                    : "/api/workspace-storage-settings/inspect",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(
                        state.intent === "move"
                            ? {
                                  workspace_directory: workspaceDirectory,
                              }
                            : {
                                  workspace_directory: workspaceDirectory,
                                  intent: state.intent,
                              },
                    ),
                },
            );
            state.message = "";
        } catch (error) {
            state.message = "";
            state.error = error.message || tr("preferences.selectedReadFailed");
        } finally {
            state.loading = false;
            render();
        }
    }

    async function confirmWorkspaceAction() {
        const workspaceDirectory =
            state.selected.workspace_directory || "";
        const migrate = state.intent === "move";
        if (!workspaceDirectory || !state.summary?.can_continue) {
            state.error = tr("preferences.chooseUsable");
            render();
            return;
        }
        state.saving = true;
        state.error = "";
        state.message = migrate
            ? tr("preferences.preparingMove")
            : tr("preferences.preparingOpen");
        render();
        try {
            if (!migrate) {
                const opening = await apiJson(
                    "/api/workspace-storage-settings/open",
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            workspace_directory: workspaceDirectory,
                            cancel_active: false,
                        }),
                    },
                );
                state.message =
                    opening.stage === "restart_waiting"
                        ? tf("preferences.waitingOpen", { count:opening.blocking_generation_runs || 0 })
                        : tr("preferences.restarting");
                render();
                window.location.assign("/startup");
                return;
            }
            const moving = await apiJson(
                "/api/workspace-storage-settings/move",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        workspace_directory: workspaceDirectory,
                        cancel_active: false,
                        return_url:
                            window.location.pathname +
                            window.location.search +
                            window.location.hash,
                    }),
                },
            );
            state.message =
                moving.stage === "waiting_for_generation_tasks"
                    ? tf("preferences.waitingMove", { count:moving.blocking_generation_tasks || 0 })
                    : tr("preferences.moveStarted");
            render();
            window.location.assign(
                moving.progress_url || "/workspace-move",
            );
            return;
        } catch (error) {
            state.message = "";
            state.error = error.message || tr("preferences.workspaceFailed");
        } finally {
            state.saving = false;
            render();
        }
    }

    function closePreferencesModal() {
        if (state.cleanupBusy || state.cloudBusy || state.autoCleanupSaving) return;
        state.open = false;
        state.intent = "";
        state.selected = {};
        state.summary = null;
        state.message = "";
        state.error = "";
        state.cleanup = null;
        state.cleanupError = '';
        state.cleanupResult = null;
        state.autoCleanupSaved = false;
        state.autoCleanupError = "";
        state.autoCleanupDaysDraft = String(state.autoCleanup?.retention_days ?? 30);
        render();
    }

    async function openPreferencesModal() {
        state.open = true;
        state.cloud = {};
        state.cloudError = '';
        state.message = "";
        state.error = "";
        render();
        await loadPreferences();
    }

    async function switchCloudStorage(enabled) {
        if (state.cloudBusy || state.saving || state.loading || state.cleanupBusy) return;
        if (!state.cloud.enabled && !state.cloud.prepared) { render(); return; }
        state.cloudBusy = true;
        state.cloudError = '';
        render();
        try {
            const response = await fetch('/api/workspace-storage-settings/cloud', {
                method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({enabled}),
            });
            const data = await response.json();
            if (!response.ok) {
                const code = data.code || data.detail?.code;
                const key = 'cloudStorage.' + code;
                state.cloudError = tr(key) === key ? 'cloud_storage_query_failed' : code;
            } else if (data.restart_required) {
                window.location.assign('/startup');
                return;
            } else {
                state.cloud.enabled = Boolean(data.enabled);
            }
        } catch (_) {
            state.cloudError = 'cloud_storage_query_failed';
        } finally {
            state.cloudBusy = false;
            render();
        }
    }

    document.addEventListener("input", (event) => {
        const path = event.composedPath ? event.composedPath() : [event.target];
        const daysInput = path.find((node) => node instanceof Element && node.matches?.("[data-cleanup-auto-days]"));
        if (!daysInput) return;
        state.autoCleanupDaysDraft = String(daysInput.value ?? "");
        syncAutoCleanupSaveButton();
    });

    document.addEventListener('change', event => {
        const path = event.composedPath ? event.composedPath() : [event.target];
        const cloudSwitch = path.find((node) => node instanceof Element && node.matches?.('[data-cloud-storage]'));
        if (cloudSwitch) {
            void switchCloudStorage(cloudSwitch.checked);
            return;
        }
        const autoSwitch = path.find((node) => node instanceof Element && node.matches?.('[data-cleanup-auto-enabled]'));
        if (autoSwitch) {
            const draftDays = parseAutoCleanupDays(state.autoCleanupDaysDraft) ?? state.autoCleanup?.retention_days ?? 30;
            void saveAutoCleanupSettings({
                enabled: Boolean(autoSwitch.checked),
                retentionDays: draftDays,
            });
        }
    });

    document.addEventListener("click", (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        if (target.closest('[data-workspace-handoff]')) {
            if (state.saving || state.loading || state.cloudBusy || state.cleanupBusy || state.cloud.enabled) return;
            state.saving = true;
            state.error = '';
            render();
            void (async () => {
                try {
                    const pages = [];
                    const visit = page => {
                        pages.push(page);
                        for (const frame of page.document.querySelectorAll('iframe')) {
                            try { if (frame.contentWindow?.location.origin === location.origin) visit(frame.contentWindow); }
                            catch (_) { /* External frames do not own this Workspace. */ }
                        }
                    };
                    visit(window);
                    const documents = pages.map(page => page.document);
                    for (const page of pages) {
                        page.document.activeElement?.blur?.();
                        if (page.location.pathname === '/static/smart-canvas.html') {
                            const prepare = page.SmartCanvasModules?.preparePageRefresh;
                            if (!prepare) throw new Error('handoff.unsaved');
                            await prepare();
                        }
                    }
                    for (const [index, page] of pages.entries()) {
                        if (page.document !== documents[index]
                            || page.SmartCanvasModules?.pageRefreshBlocked?.()
                            || page.SmartCanvasModules?.canvasPersistence?.status?.().pending) throw new Error('handoff.unsaved');
                    }
                    window.location.assign(state.automaticHandoff ? '/workspace-handoff?close=1' : '/workspace-handoff');
                } catch (_) {
                    state.error = 'handoff.unsaved';
                } finally { state.saving = false; render(); }
            })();
            return;
        }
        if (target.closest('[data-cleanup-auto-save]')) {
            const daysInput = document.querySelector('[data-cleanup-auto-days]');
            void saveAutoCleanupSettings({
                enabled: Boolean(state.autoCleanup?.enabled),
                retentionDays: daysInput ? daysInput.value : state.autoCleanupDaysDraft,
            });
            return;
        }
        if (target.closest('[data-cleanup-scan]')) { cleanupMedia(); return; }
        if (target.closest('[data-cleanup-confirm]')) { cleanupMedia(true); return; }
        if (target.closest("[data-preferences-close]")) {
            closePreferencesModal();
            return;
        }
        const intentButton = target.closest("[data-preferences-intent]");
        if (intentButton) {
            chooseIntent(intentButton.dataset.preferencesIntent);
            return;
        }
        if (target.closest("[data-preferences-choose]")) {
            chooseDirectory();
            return;
        }
        if (target.closest("[data-preferences-confirm]")) {
            confirmWorkspaceAction();
        }
    });

    document.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && state.open) {
            const path = event.composedPath ? event.composedPath() : [event.target];
            const daysInput = path.find((node) => node instanceof Element && node.matches?.("[data-cleanup-auto-days]"));
            if (daysInput) {
                event.preventDefault();
                void saveAutoCleanupSettings({
                    enabled: Boolean(state.autoCleanup?.enabled),
                    retentionDays: daysInput.value,
                });
                return;
            }
        }
        if (event.key === "Escape" && state.open) {
            event.preventDefault();
            closePreferencesModal();
        }
    });

    window.openPreferencesModal = openPreferencesModal;
    window.closePreferencesModal = closePreferencesModal;
    window.addEventListener("studio-lang-change", () => { if (state.open) render(); });
})();
