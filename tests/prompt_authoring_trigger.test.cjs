const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const context = {window:{SmartCanvasModules:{smartContainer:{}}}};
vm.runInNewContext(readFileSync(path.join(__dirname, '../static/js/smart-canvas/prompt-authoring.js'), 'utf8'), context);
const authoring = context.window.SmartCanvasModules.promptAuthoring;

function match(text, caret = text.length) {
    return authoring.quickTriggerMatch({text, caret});
}

test('opens adjacent to Chinese text and consumes a full-width slash as a template trigger', () => {
    for(const [text, trigger, query, start] of [
        ['做成油画/光照', '/', '光照', 4],
        ['参考@主角', '@', '主角', 2],
        ['把这个／换背景', '/', '换背景', 3],
        ['然后，@参考图片', '@', '参考图片', 3],
        ['A prompt /portrait', '/', 'portrait', 9],
        ['用 @lighting.png', '@', 'lighting.png', 2],
    ]){
        assert.deepEqual({...match(text)}, {trigger, rawQuery:query, start});
    }
    assert.deepEqual({...match('把这个／换背景尾巴', 7)}, {trigger:'/', rawQuery:'换背景', start:3});
    assert.equal(authoring.quickOpenIntent({data:'／',inputType:'insertText'}), true);
    assert.equal(authoring.quickOpenIntent({data:'换／',inputType:'insertText'}), true);
    assert.equal(authoring.quickOpenIntent({data:'／',inputType:'insertCompositionText',isComposing:true}), false);
});

test('plain URLs, paths, emails and whitespace after a trigger stay text', () => {
    for(const text of ['https:/', 'https://', 'https://example.test/foo', '访问https://example.test/路径/图',
        'www.example.test/文件/图', 'example.test/文件/图', 'hello@', 'hello@example.test', '用户@例子.公司',
        'folder/files', 'a/b', '@ query', '/ query']){
        assert.equal(match(text), null, text);
    }
    assert.equal(match('用户@例子.公司', 3), null);
    assert.equal(authoring.quickOpenIntent({data:'@',inputType:'insertFromPaste'}), false);
});
