const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '../../..');
const files = [
    'static/js/i18n-core.js',
    'static/js/i18n/common.js',
    'static/js/i18n/auth.js',
    'static/js/i18n/onboarding.js',
    'static/js/i18n/workspace.js',
    'static/js/i18n/model-management.js',
    'static/js/i18n/preferences.js',
    'static/js/i18n/cloud-storage.js',
    'static/js/i18n/batch-generation.js',
    'static/js/i18n/runtime.js',
    'static/js/i18n/studio.js',
    'static/js/i18n/music.js',
    'static/js/i18n/api-settings.js',
    'static/js/i18n/canvas.js',
    'static/js/i18n/smart-canvas.js',
    'static/js/i18n/comfyui-settings.js',
    'static/js/i18n.js',
];

const sandbox = {
    window: {},
    document: {
        readyState: 'complete',
        currentScript: null,
        addEventListener(){},
        createElement(){ return {}; },
        head: { appendChild(){} },
        write(){},
        querySelectorAll(){ return []; },
        documentElement: { setAttribute(){} },
    },
    localStorage: { getItem(){ return null; }, setItem(){} },
    CustomEvent: function(type, init){ return { type, ...init }; },
    console,
};
sandbox.window.dispatchEvent = function(){};

for(const file of files){
    const abs = path.join(root, file);
    new vm.Script(fs.readFileSync(abs, 'utf8'), { filename:file }).runInNewContext(sandbox);
}

const entries = sandbox.window.StudioI18n?.entries?.() || { zh:{}, en:{} };
const dict = {};
for(const key of new Set([...Object.keys(entries.zh || {}), ...Object.keys(entries.en || {})])){
    dict[key] = { zh: entries.zh?.[key], en: entries.en?.[key] };
}

const missing = [];
const bad = [];
const placeholderMismatches = [];
const awkwardPlurals = [];
const placeholders = value => [...String(value).matchAll(/\{([^{}]+)\}/g)]
    .map(match => match[1])
    .sort();
for(const [key, entry] of Object.entries(dict)){
    if(!entry || typeof entry !== 'object' || !('zh' in entry) || !('en' in entry)) missing.push(key);
    const zh = String(entry?.zh ?? '');
    const en = String(entry?.en ?? '');
    if(/[�]|璁|娴|澶|鎻|鐢|鍙|杈|绋|鏂|涓/.test(zh) || /[�]/.test(en)) bad.push(key);
    if(JSON.stringify(placeholders(zh)) !== JSON.stringify(placeholders(en))) placeholderMismatches.push(key);
    if(/\(s\)/i.test(en)) awkwardPlurals.push(key);
}

const used = new Set();
function jsFilesUnder(dir){
    return fs.readdirSync(dir, {withFileTypes:true}).flatMap(entry => {
        const target = path.join(dir, entry.name);
        if(entry.isDirectory()) return jsFilesUnder(target);
        return entry.isFile() && entry.name.endsWith('.js') ? [target] : [];
    });
}
const scanFiles = fs.readdirSync(path.join(root, 'static'))
    .filter(name => name.endsWith('.html'))
    .map(name => path.join(root, 'static', name))
    .concat(jsFilesUnder(path.join(root, 'static/js'))
        .filter(file => !path.basename(file).startsWith('i18n.monolith-') && !path.basename(file).startsWith('i18n.js.broken-')))
    .concat(path.join(root, 'backend/infinite_canvas/app.py'));

for(const file of scanFiles){
    const text = fs.readFileSync(file, 'utf8');
    for(const re of [
        /data-i18n(?:-[a-z]+)*=["']([^"']+)["']/g,
        /\btr\(\s*["']([^"']+)["']\s*\)/g,
        /\btrf\(\s*["']([^"']+)["']/g,
        /\btf\(\s*["']([^"']+)["']/g,
        /\b(?:smartMattingText|smartCascadeText|canvasMutationText|promptAuthoringText|canvasPersistenceText)\(\s*["']([^"']+)["']/g,
    ]){
        let match;
        while((match = re.exec(text))) used.add(match[1]);
    }
}

const unresolved = [...used]
    .filter(key => !/[{}]/.test(key) && !(key in dict))
    .sort();

// Enforce AGENTS.md i18n rule mechanically: forbid any new unbound CJK HTML strings
// or new hardcoded CJK literals in product JS (legacy files ratcheted at current counts).
const CJK_RE = /[\u4e00-\u9fff]/;
const HTML_UNBOUND_CJK_RATCHET = {
    'static/canvas-list.html': 13,
    'static/comfyui-settings.html': 20,
    'static/login.html': 14,
    'static/share.html': 2,
    'static/smart-canvas.html': 4,
};
const JS_HARDCODED_CJK_RATCHET = {
    'static/js/api-settings.js': 4,
    'static/js/canvas-list.js': 84,
    'static/js/canvas-share.js': 15,
    'static/js/comfyui-settings.js': 4,
    'static/js/infinite-canvas-ui/action-matrix.js': 2,
    'static/js/infinite-canvas-ui/ai-processor-dialog.js': 73,
    'static/js/infinite-canvas-ui/aspect-ratio-picker.js': 16,
    'static/js/infinite-canvas-ui/blocks/image-edit-mode-toolbar.js': 9,
    'static/js/infinite-canvas-ui/blocks/smart-canvas-dock.js': 1,
    'static/js/infinite-canvas-ui/canvas-commit-lane.js': 2,
    'static/js/infinite-canvas-ui/canvas-navigation/smart-minimap.js': 1,
    'static/js/infinite-canvas-ui/click-spark-reference.js': 5,
    'static/js/infinite-canvas-ui/component-name-tag.js': 6,
    'static/js/infinite-canvas-ui/component-surface-matrix.js': 5,
    'static/js/infinite-canvas-ui/component-surface-tracer.js': 36,
    'static/js/infinite-canvas-ui/containers-data-contract-review.js': 2,
    'static/js/infinite-canvas-ui/dialog-contract-review.js': 1,
    'static/js/infinite-canvas-ui/dialog-matrix.js': 2,
    'static/js/infinite-canvas-ui/feedback-progress-matrix.js': 2,
    'static/js/infinite-canvas-ui/feedback-progress.js': 1,
    'static/js/infinite-canvas-ui/file-media-input-contract-review.js': 1,
    'static/js/infinite-canvas-ui/file-media-input.js': 15,
    'static/js/infinite-canvas-ui/file-media-input/media-player-controls.js': 5,
    'static/js/infinite-canvas-ui/file-media-input/reference-thumbnail.js': 1,
    'static/js/infinite-canvas-ui/foundation-matrix.js': 2,
    'static/js/infinite-canvas-ui/generation-pending-halftone-prototype.js': 15,
    'static/js/infinite-canvas-ui/generation-pending-halftone-reference.js': 7,
    'static/js/infinite-canvas-ui/generation-pending-motion-reference.js': 6,
    'static/js/infinite-canvas-ui/generation-pending-performance-prototype.js': 16,
    'static/js/infinite-canvas-ui/generation-settings-picker.js': 14,
    'static/js/infinite-canvas-ui/heading-matrix.js': 3,
    'static/js/infinite-canvas-ui/image-edit-controls-matrix.js': 3,
    'static/js/infinite-canvas-ui/mention-picker.js': 4,
    'static/js/infinite-canvas-ui/menu-popover-contract-review.js': 1,
    'static/js/infinite-canvas-ui/menu-popover-matrix.js': 2,
    'static/js/infinite-canvas-ui/navigation-command-contract-review.js': 1,
    'static/js/infinite-canvas-ui/nodes/shared.js': 2,
    'static/js/infinite-canvas-ui/prompt-template-library.js': 46,
    'static/js/infinite-canvas-ui/selection-adjustment-contract-review.js': 2,
    'static/js/infinite-canvas-ui/selection-adjustment-matrix.js': 2,
    'static/js/infinite-canvas-ui/text-entry-contract-review.js': 3,
    'static/js/infinite-canvas-ui/text-entry-matrix.js': 1,
    'static/js/infinite-canvas-ui/workspace-asset-library.js': 48,
    'static/js/model-vendor-icons.js': 3,
    'static/js/smart-canvas.js': 27,
    'static/js/smart-canvas/canvas-mutation.js': 12,
    'static/js/smart-canvas/canvas-opening.js': 6,
    'static/js/smart-canvas/canvas-persistence.js': 19,
    'static/js/smart-canvas/generation-cascade.js': 14,
    'static/js/smart-canvas/generation-log-modal.js': 11,
    'static/js/smart-canvas/generation-provider.js': 1,
    'static/js/smart-canvas/node-review-fixture.js': 17,
    'static/js/smart-canvas/prompt-authoring.js': 8,
    'static/js/smart-canvas/smart-depth-map.js': 7,
    'static/js/smart-canvas/smart-matting.js': 16,
    'static/js/smart-canvas/task-modals.js': 13,
};

const unboundHtmlViolations = [];
for(const name of fs.readdirSync(path.join(root, 'static')).sort()){
    if(!name.endsWith('.html') || name === 'ui-component-library.html') continue;
    const rel = `static/${name}`;
    const text = fs.readFileSync(path.join(root, rel), 'utf8')
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/<!--[\s\S]*?-->/g, '');
    let count = 0;
    for(const m of text.matchAll(/<([a-zA-Z0-9-]+)([^>]*)>/g)){
        const attrs = m[2];
        if(/data-i18n/i.test(attrs)) continue;
        for(const am of attrs.matchAll(/\b(placeholder|title|aria-label|label|hint|description|confirm-label|cancel-label)=("([^"]*)"|'([^']*)')/gi)){
            const val = am[3] ?? am[4] ?? '';
            if(CJK_RE.test(val)) count++;
        }
    }
    for(const m of text.matchAll(/<([a-zA-Z0-9-]+)([^>]*)>([^<]+)<\/\1>/g)){
        if(/data-i18n/i.test(m[2])) continue;
        if(CJK_RE.test(m[3])) count++;
    }
    const limit = HTML_UNBOUND_CJK_RATCHET[rel] || 0;
    if(count > limit){
        unboundHtmlViolations.push(`${rel}: ${count} unbound CJK UI strings (max ${limit})`);
    }
}

const hardcodedJsViolations = [];
for(const abs of jsFilesUnder(path.join(root, 'static/js')).sort()){
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    if(
        rel.startsWith('static/js/i18n/') ||
        rel === 'static/js/i18n.js' ||
        rel === 'static/js/i18n-core.js' ||
        rel.startsWith('static/js/ui-component-library/') ||
        rel.endsWith('-case.js') ||
        rel === 'static/js/smart-canvas/lighting-intent.js' ||
        rel === 'static/js/music-lab-prototype.js'
    ) continue;
    const stripped = fs.readFileSync(abs, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const withoutMatchers = stripped.replace(/\bsignals\s*:\s*\[[\s\S]*?\]/g, 'signals:[]');
    let count = 0;
    for(const line of withoutMatchers.split('\n')){
        const code = line.replace(/\/\/.*$/, '');
        for(const _ of code.matchAll(/(["'`])(?:\\.|(?!\1).)*[\u4e00-\u9fff](?:\\.|(?!\1).)*\1/g)){
            count++;
        }
    }
    const limit = JS_HARDCODED_CJK_RATCHET[rel] || 0;
    if(count > limit){
        hardcodedJsViolations.push(`${rel}: ${count} hardcoded CJK literals (max ${limit})`);
    }
}

const bannedSmartTerms = [];
const smartI18nSource = fs.readFileSync(path.join(root, 'static/js/i18n/smart-canvas.js'), 'utf8');
for(const m of smartI18nSource.matchAll(/"([^"]+)":\s*\{\s*zh:\s*"([^"]*)"/g)){
    for(const banned of ['智能分组', '循环节点', '画布框']){
        if(m[2].includes(banned)) bannedSmartTerms.push(`${m[1]} (${banned})`);
    }
}

if(
    missing.length || bad.length || placeholderMismatches.length ||
    awkwardPlurals.length || unresolved.length ||
    unboundHtmlViolations.length || hardcodedJsViolations.length || bannedSmartTerms.length
){
    if(missing.length) console.error('Missing zh/en:', missing.join(', '));
    if(bad.length) console.error('Possible mojibake:', bad.join(', '));
    if(placeholderMismatches.length) console.error('Placeholder mismatches:', placeholderMismatches.join(', '));
    if(awkwardPlurals.length) console.error('Parenthesized English plurals:', awkwardPlurals.join(', '));
    if(unresolved.length) console.error('Unresolved keys:', unresolved.join(', '));
    if(unboundHtmlViolations.length) console.error('Unbound CJK HTML strings:', unboundHtmlViolations.join('; '));
    if(hardcodedJsViolations.length) console.error('Hardcoded CJK JS literals:', hardcodedJsViolations.join('; '));
    if(bannedSmartTerms.length) console.error('Disallowed Smart Canvas terms:', bannedSmartTerms.join(', '));
    process.exit(1);
}

console.log(`i18n ok: ${Object.keys(dict).length} keys`);
