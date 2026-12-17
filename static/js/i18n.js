(function(){
    const scripts = [
        '/static/js/i18n-core.js?v=asset-e739513c9174',
        '/static/js/i18n/common.js?v=asset-a4916691b269',
        '/static/js/i18n/auth.js?v=asset-c98cdd7c91e9',
        '/static/js/i18n/onboarding.js?v=asset-e239958de25d',
        '/static/js/i18n/workspace.js?v=asset-7ec57eaf4188',
        '/static/js/i18n/model-management.js?v=asset-8d6f08239426',
        '/static/js/i18n/preferences.js?v=asset-a5aa9d25b302',
        '/static/js/i18n/batch-generation.js?v=asset-b6f038c1cbd0',
        '/static/js/i18n/runtime.js?v=asset-481887aa9882',
        '/static/js/i18n/music.js?v=asset-c968cde59586',
        '/static/js/i18n/studio.js?v=asset-1b9c7049dc10',
        '/static/js/i18n/api-settings.js?v=asset-6a8e4ad0c4c1',
        '/static/js/i18n/canvas.js?v=asset-197b01d4bae0',
        '/static/js/i18n/smart-canvas.js?v=asset-27ae19820da8',
    ];
    const tags = scripts.map(src => '<script src="' + src + '"></script>').join('');
    if(document.readyState === 'loading' && document.currentScript){
        document.write(tags);
        return;
    }
    scripts.reduce((promise, src) => promise.then(() => new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.onload = resolve;
        script.onerror = reject;
        document.head.appendChild(script);
    })), Promise.resolve()).then(() => window.StudioI18n?.apply?.()).catch(err => console.error('Failed to load i18n modules', err));
})();
