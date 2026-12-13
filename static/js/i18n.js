(function(){
    const scripts = [
        '/static/js/i18n-core.js?v=asset-31c5af178698',
        '/static/js/i18n/common.js?v=asset-a4916691b269',
        '/static/js/i18n/auth.js?v=asset-e53e0e071b46',
        '/static/js/i18n/onboarding.js?v=asset-c0905b266684',
        '/static/js/i18n/workspace.js?v=asset-0d228a852242',
        '/static/js/i18n/model-management.js?v=asset-29b118c81017',
        '/static/js/i18n/preferences.js?v=asset-d7f6baeaa22e',
        '/static/js/i18n/cloud-storage.js?v=asset-d576e6096d48',
        '/static/js/cloud-records.js?v=asset-672387e62ee0',
        '/static/js/i18n/batch-generation.js?v=asset-b6f038c1cbd0',
        '/static/js/i18n/runtime.js?v=asset-00d851f75d8b',
        '/static/js/i18n/music.js?v=asset-0a39d18bfaa5',
        '/static/js/i18n/studio.js?v=asset-1b9c7049dc10',
        '/static/js/i18n/api-settings.js?v=asset-07193535dac5',
        '/static/js/i18n/canvas.js?v=asset-197b01d4bae0',
        '/static/js/i18n/smart-canvas.js?v=asset-3fe856b5af96',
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
