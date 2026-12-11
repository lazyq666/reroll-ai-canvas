const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('static/js/theme.js', 'utf8');

function fixture({saved = {}, dark = false, search = '', parentTheme, blocked = false} = {}) {
    const storage = new Map(Object.entries(saved)), events = new Map(), mediaEvents = new Map();
    const root = {dataset: {}}, messages = [], changed = [];
    const media = {matches: dark, addEventListener: (name, fn) => mediaEvents.set(name, fn)};
    const context = {
        URLSearchParams,
        CustomEvent: class { constructor(type, {detail}) { this.type = type; this.detail = detail; } },
        document: {documentElement: root, querySelectorAll: () => [{contentWindow: {postMessage: data => messages.push(data)}}]},
        localStorage: {
            getItem(key) { if (blocked) throw Error('blocked'); return storage.get(key) || null; },
            setItem(key, value) { if (blocked) throw Error('blocked'); storage.set(key, value); },
            removeItem(key) { if (blocked) throw Error('blocked'); storage.delete(key); }
        },
        location: {search},
        matchMedia: () => media,
        addEventListener: (name, fn) => events.set(name, fn),
        dispatchEvent: event => changed.push(event.detail.theme),
    };
    context.window = context;
    context.parent = parentTheme ? {StudioTheme: {get: () => parentTheme}} : context;
    vm.runInNewContext(source, context);
    return {root, storage, messages, changed, api: context.StudioTheme,
        event: (name, event) => events.get(name)(event),
        system(dark) { media.matches = dark; mediaEvents.get('change')(); }};
}

let f = fixture({saved: {studio_theme: 'dark'}});
assert.equal(f.root.dataset.uiTheme, 'dark', 'blocking bootstrap paints saved preference');
assert.equal(f.api.get(), 'dark');
f.api.apply();
assert.equal(f.api.get(), 'dark', 'legacy no-argument apply must preserve resolved theme');
f.api.set('light');
assert.equal(f.storage.get('studio_theme'), 'light');
assert.equal(f.storage.get('canvas_theme'), 'light');
f.system(true);
assert.equal(f.api.get(), 'light', 'manual choice wins over system');
assert.equal(fixture({saved: Object.fromEntries(f.storage), dark: true}).api.get(), 'light');
f.api.set('system');
assert.equal(f.api.get(), 'dark');
assert.equal(f.storage.has('canvas_theme'), false);
f.system(false);
assert.equal(f.api.get(), 'light');
assert.equal(f.messages.at(-1).theme, 'light');

f = fixture({saved: {canvas_theme: 'dark'}});
assert.equal(f.api.get(), 'dark', 'legacy preference remains supported');
f = fixture({dark: true, blocked: true});
assert.equal(f.api.get(), 'dark', 'storage restrictions do not break first paint');
f.system(false);
assert.equal(f.api.get(), 'light');
f.api.set('dark');
assert.equal(f.api.get(), 'dark');
f.system(true);
f.system(false);
assert.equal(f.api.get(), 'dark', 'blocked storage still preserves this session manual choice');

f = fixture({saved: {studio_theme: 'light'}, parentTheme: 'dark'});
assert.equal(f.api.get(), 'dark', 'new/reloaded frame inherits current shell');
f.event('message', {data: {type: 'studio-theme', theme: 'light'}});
assert.equal(f.api.get(), 'light');
f.event('message', {data: {type: 'studio-theme', theme: 'dark'}});
assert.equal(f.api.get(), 'dark');
assert.equal(f.storage.get('studio_theme'), 'light', 'shell message never persists a manual choice');
f.event('message', {data: {type: 'studio-theme', theme: 'invalid'}});
assert.equal(f.api.get(), 'dark');
f.storage.set('studio_theme', 'light');
f.event('storage', {key: 'studio_theme'});
assert.equal(f.api.get(), 'light');
f.storage.clear();
f.system(true);
f.event('storage', {key: null});
assert.equal(f.api.get(), 'dark');

f = fixture({search: '?token-review-theme=dark', saved: {studio_theme: 'light'}});
f.api.set('light');
f.event('message', {data: {type: 'studio-theme', theme: 'light'}});
assert.equal(f.api.get(), 'dark');
assert.equal(f.storage.get('studio_theme'), 'light', 'review is isolated from preferences');
console.log('Theme preference, system, legacy, frame and review contracts passed.');
