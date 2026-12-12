(function () {
    const KEY = 'studio_theme';
    const LEGACY_KEY = 'canvas_theme';
    const root = document.documentElement;
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    const valid = value => value === 'light' || value === 'dark';
    const review = new URLSearchParams(window.location.search).get('token-review-theme');
    const reviewTheme = valid(review) ? review : null;
    let inheritedTheme = null;
    let sessionPreference;
    let renderedTheme;

    function preference() {
        if (sessionPreference) return sessionPreference;
        try {
            const saved = localStorage.getItem(KEY);
            if (valid(saved) || saved === 'system') return saved;
            const legacy = localStorage.getItem(LEGACY_KEY);
            if (valid(legacy)) return legacy;
        } catch (_) {}
        return 'system';
    }

    function resolve() {
        if (reviewTheme) return reviewTheme;
        if (inheritedTheme) return inheritedTheme;
        const saved = preference();
        return valid(saved) ? saved : media?.matches ? 'dark' : 'light';
    }

    function render(theme) {
        const next = reviewTheme || (valid(theme) ? theme : resolve());
        const changed = next !== renderedTheme;
        renderedTheme = next;
        root.dataset.uiTheme = next;
        if (changed) {
            window.dispatchEvent(new CustomEvent('studio-theme-change', { detail: { theme: next } }));
            document.querySelectorAll('iframe').forEach(frame => {
                frame.contentWindow?.postMessage({ type: 'studio-theme', theme: next }, '*');
            });
        }
    }

    // Read the live shell before styles load, including its temporary review theme.
    try {
        if (window.parent !== window) {
            const parentTheme = window.parent.StudioTheme?.get?.();
            if (valid(parentTheme)) inheritedTheme = parentTheme;
        }
    } catch (_) {}

    window.StudioTheme = Object.freeze({
        key: KEY,
        get: () => renderedTheme,
        preference,
        apply(theme) { render(theme); },
        set(theme) {
            if (!valid(theme) && theme !== 'system') return;
            sessionPreference = theme;
            if (!reviewTheme) {
                try {
                    localStorage.setItem(KEY, theme);
                    // Keep the supported legacy preference reader in sync.
                    if (valid(theme)) localStorage.setItem(LEGACY_KEY, theme);
                    else localStorage.removeItem(LEGACY_KEY);
                } catch (_) {}
            }
            inheritedTheme = null;
            render(valid(theme) ? theme : resolve());
        }
    });

    render(resolve());
    window.addEventListener('message', event => {
        if (event.data?.type !== 'studio-theme' || !valid(event.data.theme)) return;
        inheritedTheme = event.data.theme;
        render(inheritedTheme);
    });
    window.addEventListener('storage', event => {
        if (event.key === KEY || event.key === LEGACY_KEY || event.key === null) {
            inheritedTheme = null;
            sessionPreference = null;
            render(resolve());
        }
    });
    media?.addEventListener('change', () => {
        if (!inheritedTheme && preference() === 'system') render(resolve());
    });
})();
