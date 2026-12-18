/*
 * Smart Canvas Prompt Authoring Module
 *
 * Owns restoration and resolution of the complete Generation Recipe: authored
 * text, mention tokens, upstream prompts and referenced media. Composer preview
 * and Generation Run submission must consume this same interface.
 */
const promptAuthoringContainerModule = window.SmartCanvasModules?.smartContainer;
if(!promptAuthoringContainerModule) throw new Error('Smart Container Module failed to load');

const promptAuthoringFallbacks = Object.freeze({
    'smart.kindAudio':'音频',
    'smart.kindImage':'图片',
    'smart.kindVideo':'视频',
    'canvas.imageNumber':'图{number}',
    'smart.mediaNumber':'{kind}{count}',
    'smart.localTextTooLarge':'本次生成合并的 TXT 文本超过 2MB'
});
const promptCharacterSegmenter = new Intl.Segmenter(undefined, {
    granularity:'grapheme'
});
function promptAuthoringText(key, values={}){
    const translated = typeof tr === 'function'
        ? tr(key)
        : window.StudioI18n?.t?.(key);
    const text = translated && translated !== key
        ? translated
        : (promptAuthoringFallbacks[key] || key);
    return Object.entries(values).reduce(
        (result,[name,value]) => result.replaceAll(`{${name}}`, String(value)),
        text
    );
}
function promptAuthoringMediaKind(ref){
    const kind = ref.kind || mediaKindForItem(ref);
    return ['image','video','audio'].includes(kind) ? kind : 'image';
}
function promptAuthoringReferenceLabels(refs){
    const counts = {image:0,video:0,audio:0};
    return refs.map(ref => {
        const kind = promptAuthoringMediaKind(ref);
        const number = ++counts[kind];
        return kind === 'image'
            ? promptAuthoringText('canvas.imageNumber', {number})
            : promptAuthoringText('smart.mediaNumber', {
                kind:promptAuthoringText(kind === 'video' ? 'smart.kindVideo' : 'smart.kindAudio'),
                count:number
            });
    });
}
function promptAuthoringDreaminaReferenceLabels(refs){
    const counts = {image:0,video:0,audio:0};
    const kinds = {image:'图片',video:'视频',audio:'音频'};
    return refs.map(ref => {
        const kind = promptAuthoringMediaKind(ref);
        return `@${kinds[kind]}${++counts[kind]}`;
    });
}

function promptAuthoringQuickTrigger(text='', caret=0){
    const offset = Math.max(0, Number(caret) || 0);
    const value = String(text || '');
    const before = value.slice(0, offset);
    const match = /([/@／])([^/@／\r\n]*)$/u.exec(before);
    if(!match || /^\s/u.test(match[2])) return null;
    const prefix = before.slice(0, match.index);
    if(prefix && !/[\s\p{Script=Han}、。！？；：，（）【】「」]$/u.test(prefix)) return null;
    const token = prefix.split(/[\s、。！？；：，（）【】「」]/u).at(-1);
    if(/(?:[a-z][a-z\d+.-]*:\/\/|www\.|[\p{L}\d-]+\.[\p{L}]{2,}(?::\d+)?\/)/iu.test(token)) return null;
    const trigger = match[1] === '／' ? '/' : match[1];
    if(trigger === '@' && /[\p{L}\d_.+-]$/u.test(prefix)
        && /^[^\s@/.]+\.[^\s@/.]+/u.test(value.slice(match.index + 1))) return null;
    return {trigger, rawQuery:match[2], start:match.index};
}
function promptAuthoringQuickOpenIntent(options={}){
    if(options.isComposing || options.inputType !== 'insertText') return false;
    return /[@/／]$/u.test(options.data || '');
}
function promptAuthoringWheelIntent(options={}){
    if(options.modal) return 'modal';
    if(options.modifier) return 'zoom';
    if(options.farPresentation) return 'pan';
    if(options.localOwnsWheel) return 'local';
    if(options.localCanScroll) return 'local';
    return 'pan';
}

function collectPromptAuthoringParts(root=promptInput){
    if(!root) return [];
    // One-way compatibility migration: old Prompt Template tokens carried a
    // frozen text snapshot. They now become ordinary editable text as soon as
    // the authoring surface is restored or resolved.
    root.querySelectorAll?.('.prompt-template-token').forEach(token => {
        token.replaceWith(document.createTextNode(token.dataset.promptText || ''));
    });
    const parts = [];
    const walk = node => {
        if(node.nodeType === Node.TEXT_NODE){
            if(node.textContent) parts.push({type:'text', text:node.textContent});
            return;
        }
        if(node.nodeType !== Node.ELEMENT_NODE) return;
        if(node.classList?.contains('mention-image-token')){
            let assetUris = {};
            try { assetUris = JSON.parse(node.dataset.assetUris || '{}') || {}; } catch(e) { assetUris = {}; }
            const kind = node.dataset.kind || 'image';
            parts.push({
                type:'image',
                referenceMode:node.dataset.referenceMode || '',
                kind,
                url:node.dataset.url || '',
                name:node.dataset.name || (kind === 'audio' ? promptAuthoringText('smart.kindAudio') : promptAuthoringText('smart.kindImage')),
                nodeId:node.dataset.nodeId || '',
                imageIndex:Number(node.dataset.imageIndex || 0),
                outputId:node.dataset.outputId || '',
                inputInstanceId:node.dataset.inputInstanceId || '',
                asset_uris:assetUris
            });
            return;
        }
        if(node.tagName === 'BR'){
            parts.push({type:'text', text:'\n'});
            return;
        }
        const blockTags = new Set(['DIV','P','LI','SECTION','ARTICLE','HEADER','FOOTER','BLOCKQUOTE']);
        const isBlock = node !== root && blockTags.has(node.tagName);
        if(isBlock && parts.length && parts[parts.length - 1]?.text && !/\n$/.test(parts[parts.length - 1].text)){
            parts.push({type:'text', text:'\n'});
        }
        node.childNodes.forEach(walk);
        if(isBlock) parts.push({type:'text', text:'\n'});
    };
    root.childNodes.forEach(walk);
    return parts;
}
function promptAuthoringCharacterText(root=promptInput){
    return collectPromptAuthoringParts(root)
        .filter(part => part.type === 'text')
        .map(part => part.text || '')
        .join('')
        .replace(/\r/g, '');
}
function promptAuthoringCharacterCount(text=''){
    let count = 0;
    for(const _segment of promptCharacterSegmenter.segment(String(text ?? ''))) count += 1;
    return count;
}
function promptAuthoringPlainText(parts){
    let text = '';
    (parts || []).forEach(part => {
        if(part.type === 'text'){
            text += part.text || '';
            return;
        }
        if(part.type === 'image') text += `@${part.name || promptAuthoringText('smart.kindImage')}`;
    });
    return text.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function promptAuthoringReferenceBelongsToNode(ref, node){
    if(!ref || !node) return false;
    if(ref.nodeId && String(ref.nodeId) === String(node.id || '')) return true;
    if(ref.outputId && (node.images || []).some(
        item => String(item?.outputId || '') === String(ref.outputId)
    )){
        return true;
    }
    if(ref.inputInstanceId || ref.outputId || ref.nodeId) return false;
    return Boolean(ref.url && (node.images || []).some(item => item?.url === ref.url));
}
function promptAuthoringStoredImages(node){
    if(!node) return [];
    const stored = [node.recipeSourceRefs, node.runInputRefs, node.runPromptRefs]
        .find(refs => Array.isArray(refs) && refs.length);
    return (stored || []).map(ref => ({...ref}));
}
function promptAuthoringDefaultImages(node, overrideDefaultImages=null, consumeDefault=false, context=null){
    if(Array.isArray(overrideDefaultImages)) return overrideDefaultImages;
    const stored = promptAuthoringStoredImages(node);
    const connected = typeof activeInputImagesFor === 'function'
        ? activeInputImagesFor(node, consumeDefault, context).filter(ref => ref?.url)
        : [];
    const manual = typeof manualReferenceImagesFor === 'function'
        ? manualReferenceImagesFor(node).filter(ref => ref?.url && ref?.kind !== 'text')
        : [];
    // Live Connections are the current input contract. Frozen Generation Run
    // references remain on the Node for history/rerun, but must not resurrect
    // a source that has been disconnected or deleted while another live input
    // still exists.
    if(connected.length){
        return uniqueReferenceImages([...connected, ...manual]);
    }
    const storedOnlyReferencesOwnOutput = stored.length > 0
        && stored.every(ref => promptAuthoringReferenceBelongsToNode(ref, node));
    if(stored.length && !storedOnlyReferencesOwnOutput){
        // Resolve the whole recipe before deduplication can hide an unavailable image.
        return [...stored, ...manual];
    }
    return defaultReferenceImagesFor(node, consumeDefault, context);
}
function promptAuthoringTextReferences(node, context=null){
    if(!node || typeof composerTextReferenceNodesFor !== 'function') return [];
    return composerTextReferenceNodesFor(node, context);
}
function promptAuthoringInputText(node, textRefs, context=null){
    const seen = new Set();
    return (textRefs || [])
        .filter(ref => ref?.id !== node?.id)
        .map(ref => textForNode(ref, context).trim())
        .filter(text => {
            if(!text || seen.has(text)) return false;
            seen.add(text);
            return true;
        })
        .join('\n\n');
}
function promptAuthoringLocalTextReferences(node){
    return Array.isArray(node?.localTextRefs)
        ? node.localTextRefs.filter(ref => ref?.url).map(ref => ({...ref}))
        : [];
}
function promptAuthoringLocalTextValidation(refs){
    const errors = (refs || []).filter(ref => ref?.textError).map(ref => `${ref.name || 'TXT'}：${ref.textError}`);
    const totalBytes = (refs || []).reduce((sum, ref) => sum + Math.max(0, Number(ref?.textBytes || 0)), 0);
    if(totalBytes > 2 * 1024 * 1024) errors.push(promptAuthoringText('smart.localTextTooLarge'));
    return errors;
}
function promptAuthoringOrderedTextInputs(node, textRefs, localTextRefs, context=null){
    // Preview and submission consume the same ordered entries, including group
    // text and TXT snapshots. Media keeps its own relative order in inputRefOrder.
    return promptAuthoringMigrationOrderRefs(node, [
        ...textRefs.map(ref => ({key:`text|${ref.id}`, nodeId:ref.id, text:textForNode(ref, context).trim()})),
        ...localTextRefs.map(ref => ({key:inputRefKey(ref), inputInstanceId:ref.inputInstanceId, text:String(ref.textSnapshot || '').trim()}))
    ], entry => entry.key);
}
function promptAuthoringJoinUnique(parts){
    const seen = new Set();
    return (parts || []).map(value => String(value || '').trim()).filter(value => {
        if(!value || seen.has(value)) return false;
        seen.add(value);
        return true;
    }).join('\n\n');
}
function promptAuthoringDraftFromInput(node, inputText=''){
    if(!node) return {html:'', text:''};
    inputText = String(inputText || '').trim();
    const hasDraft = Object.prototype.hasOwnProperty.call(node, 'promptDraftHtml')
        || Object.prototype.hasOwnProperty.call(node, 'promptDraftText');
    const draftHtml = String(node.promptDraftHtml || '');
    const draftText = String(node.promptDraftText || '').trim();
    const runPrompt = String(node.runPrompt || '').trim();
    const duplicatedResolvedPrompt = Boolean(
        inputText
        && draftText === inputText
        && runPrompt === inputText
    );
    const restoreGenerationSnapshot = Boolean(
        node.generationOutputNode
        && runPrompt
        && (
            (!draftHtml && !draftText)
            || duplicatedResolvedPrompt
        )
    );
    // A Generation Output may have no authored draft when its prompt came
    // entirely from upstream text Nodes. Its frozen runPrompt is still the
    // original generation information and must remain visible when selected.
    if(restoreGenerationSnapshot){
        const rebuilt = typeof promptHtmlWithMentionTokens === 'function'
            ? promptHtmlWithMentionTokens(runPrompt, node.runPromptRefs || [])
            : '';
        return {
            html:rebuilt || '',
            text:runPrompt,
            restoredGenerationSnapshot:true
        };
    }
    if(duplicatedResolvedPrompt) return {html:'', text:''};
    if(hasDraft) return {html:draftHtml, text:String(node.promptDraftText || '')};
    if(inputText && runPrompt === inputText) return {html:'', text:''};
    const rebuilt = typeof promptHtmlWithMentionTokens === 'function'
        ? promptHtmlWithMentionTokens(runPrompt, node.runPromptRefs || [])
        : '';
    return {html:rebuilt || '', text:runPrompt};
}
function promptAuthoringDraft(node, context=null){
    if(!node) return {html:'', text:''};
    const textRefs = promptAuthoringTextReferences(node, context);
    const inputText = promptAuthoringInputText(node, textRefs, context).trim();
    return promptAuthoringDraftFromInput(node, inputText);
}
function restorePromptAuthoring(node, context=null){
    const draft = promptAuthoringDraft(node, context);
    promptInput.innerHTML = draft.html;
    collectPromptAuthoringParts(promptInput);
    if(!draft.html && draft.text) setPromptText(draft.text);
    return {...draft};
}
function resolvePromptAuthoring(node, overrideDefaultImages=null, consumeDefault=false, context=null, sourceSettings=settings, editor=promptInput){
    const parts = collectPromptAuthoringParts(editor);
    const originalPrompt = promptAuthoringPlainText(parts);
    const blockedRefs = blockedInputRefKeys(node);
    const defaultImages = promptAuthoringDefaultImages(
        node,
        overrideDefaultImages,
        consumeDefault,
        context
    ).filter(img => !blockedRefs.has(inputRefKey(img)));
    const filteredDefaultImages = defaultImages.filter(img => img?.url);
    // Agent connection mentions resolve against the live input, never a stale URL snapshot.
    parts.forEach(part => {
        if(part.type !== 'image' || part.referenceMode !== 'connection') return;
        const current = filteredDefaultImages.find(ref => ref.nodeId === part.nodeId && Number(ref.imageIndex) === Number(part.imageIndex));
        if(current) Object.assign(part, current);
        else part.url = '';
    });
    const mentionedRefs = parts
        .filter(part => part.type === 'image' && part.url && !blockedRefs.has(inputRefKey(part)))
        .map(part => ({...part, kind:part.kind || 'image'}));
    const frameRoles = sourceSettings?.apiKind === 'video' && sourceSettings?.videoUseFrameRoles;
    const refs = promptAuthoringMigrationOrderRefs(
        node,
        uniqueReferenceImages([...filteredDefaultImages, ...mentionedRefs]),
        inputRefKey
    )
        .map((img, index) => ({
            ...img,
            role:promptAuthoringMigrationReferenceRole(index, frameRoles)
        }));
    let hasMentionToken = false;
    const referenceLabels = promptAuthoringReferenceLabels(refs);
    const dreaminaAllAround = sourceSettings?.apiKind === 'video'
        && sourceSettings?.videoProvider === 'jimeng'
        && sourceSettings?.videoReferenceMode === 'multimodal_all_around';
    const promptLabels = dreaminaAllAround ? promptAuthoringDreaminaReferenceLabels(refs) : referenceLabels;
    const refMap = new Map();
    refs.forEach((img, index) => refMap.set(inputRefKey(img), promptLabels[index]));
    let body = '';
    parts.forEach(part => {
        if(part.type === 'text'){
            body += part.text;
            return;
        }
        if(!part.url) return;
        hasMentionToken = true;
        const mentionedKey = inputRefKey(part);
        if(blockedRefs.has(mentionedKey) || !refMap.has(mentionedKey)){
            body += `@${part.name || promptAuthoringText('smart.kindImage')}`;
            return;
        }
        body += refMap.get(mentionedKey);
    });
    body = promptAuthoringNormalizeMigrationPrompt(body);
    const textRefs = promptAuthoringTextReferences(node, context);
    const localTextRefs = promptAuthoringLocalTextReferences(node);
    const textInputs = promptAuthoringOrderedTextInputs(node, textRefs, localTextRefs, context);
    const validationErrors = promptAuthoringLocalTextValidation(localTextRefs);
    const missingImage = ref => (ref?.kind || 'image') === 'image' && !String(ref?.url || '').trim();
    if(defaultImages.some(missingImage) || parts.some(part => part.type === 'image'
        && missingImage(part) && !blockedRefs.has(inputRefKey(part)))){
        validationErrors.push(promptAuthoringText('smart.referenceImageUnavailable'));
    }
    body = promptAuthoringJoinUnique([...textInputs.map(entry => entry.text), body]);
    const displayPrompt = originalPrompt || body;
    const resolvedRefs = refs.map((img, index) => ({
        url:img.url,
        name:img.name || referenceLabels[index],
        kind:img.kind || mediaKindForItem(img),
        nodeId:img.nodeId || '',
        imageIndex:img.imageIndex ?? '',
        outputId:img.outputId || '',
        inputInstanceId:img.inputInstanceId || '',
        asset_uris:img.asset_uris || {},
        ...Object.fromEntries(
            ['natural_w','natural_h','naturalWidth','naturalHeight','width','height','w','h']
                .map(key => [key, Number(img[key])])
                .filter(([, value]) => Number.isFinite(value) && value > 0)
        ),
        role:img.role || `image_${index + 1}`
    }));
    return {
        prompt:body,
        displayPrompt,
        refs:resolvedRefs,
        textRefs:textRefs.map(ref => ({...ref})),
        localTextRefs,
        textInputs,
        validationErrors,
        mentioned:hasMentionToken
    };
}
function resolvePromptAuthoringFromNodeDraft(node, defaultImages, context=null, sourceSettings=settings){
    const oldHtml = promptInput.innerHTML;
    restorePromptAuthoring(node, context);
    try {
        return resolvePromptAuthoring(node, defaultImages, false, context, sourceSettings);
    } finally {
        promptInput.innerHTML = oldHtml;
    }
}

function promptAuthoringNormalizeMigrationPrompt(value){
    return String(value || '')
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
function promptAuthoringMigrationOrderRefs(node, refs=[], keyForRef=inputRefKey){
    const values = [...(refs || [])];
    const order = Array.isArray(node?.inputRefOrder) ? node.inputRefOrder.filter(Boolean) : [];
    if(!order.length || values.length < 2) return values;
    const ranks = new Map(order.map((key, index) => [key, index]));
    return values.map((item, index) => ({
        item,
        index,
        rank:ranks.has(keyForRef(item)) ? ranks.get(keyForRef(item)) : Number.MAX_SAFE_INTEGER
    })).sort((a, b) => (a.rank - b.rank) || (a.index - b.index)).map(entry => entry.item);
}
function promptAuthoringMigrationReferenceRole(index, frameRoles=false, existingRole=''){
    if(frameRoles){
        if(index === 0) return 'first_frame';
        if(index === 1) return 'last_frame';
    }
    return String(existingRole || `image_${index + 1}`);
}

const promptAuthoringEditorContexts = new WeakMap();

function bindPromptAuthoringEditor(editor, context){
    const controller = new AbortController();
    const listen = (type, handler) => editor.addEventListener(type, handler, {signal:controller.signal});
    promptAuthoringEditorContexts.set(editor, context);
    const change = event => {
        context.onChange();
        maybeOpenMentionPicker(editor, context.node(), {allowOpen:promptAuthoringQuickOpenIntent(event)});
    };
    listen('input', change);
    listen('compositionstart', () => { promptQuickComposing = true; });
    listen('compositionend', event => {
        promptQuickComposing = false;
        change({data:event.data,inputType:'insertText'});
    });
    listen('keydown', event => {
        if(handlePromptQuickPickerKeydown(event, editor)) return;
        if((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing && !promptQuickComposing && !event.repeat){
            event.preventDefault();
            context.onSubmit?.();
        }
    });
    listen('keyup', event => {
        if(!['ArrowDown','ArrowUp'].includes(event.key)) maybeOpenMentionPicker(editor, context.node());
    });
    listen('mouseup', () => saveMentionRange(editor));
    listen('focus', () => saveMentionRange(editor));
    listen('paste', event => {
        if(!event.clipboardData?.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        context.onFiles?.([...event.clipboardData.files]);
    });
    return () => {
        if(promptQuickTargetEl === editor) closeMentionPicker();
        controller.abort();
        promptAuthoringEditorContexts.delete(editor);
    };
}

window.SmartCanvasModules = window.SmartCanvasModules || {};
window.SmartCanvasModules.promptAuthoring = Object.freeze({
    bindEditor:bindPromptAuthoringEditor,
    editorContext(editor){
        return promptAuthoringEditorContexts.get(editor);
    },
    resolveEditor({editor, references=[], settings:sourceSettings={engine:'api',apiKind:'image'}}){
        return resolvePromptAuthoring(null, references, false, null, sourceSettings, editor);
    },
    quickTrigger({text='',caret=0}={}){
        return promptAuthoringQuickTrigger(text, caret)?.trigger || '';
    },
    quickTriggerMatch({text='',caret=0}={}){
        return promptAuthoringQuickTrigger(text, caret);
    },
    quickOpenIntent(options={}){
        return promptAuthoringQuickOpenIntent(options);
    },
    wheelIntent(options={}){
        return promptAuthoringWheelIntent(options);
    },
    parts(root=promptInput){
        return collectPromptAuthoringParts(root).map(part => ({...part}));
    },
    plainText(root=promptInput){
        return promptAuthoringPlainText(collectPromptAuthoringParts(root));
    },
    characterText(root=promptInput){
        return promptAuthoringCharacterText(root);
    },
    characterCount(text=''){
        return promptAuthoringCharacterCount(text);
    },
    restore({nodeId='', node=null, context=null}={}){
        const target = node || (nodeId ? nodes.find(item => item.id === nodeId) : null);
        return restorePromptAuthoring(target, context);
    },
    resolve({nodeId='', node=null, defaultImages=null, consumeDefault=false, context=null, settings:sourceSettings=null}={}){
        const target = node || (nodeId ? nodes.find(item => item.id === nodeId) : window.SmartCanvasModules.viewportSelection.selection.node());
        if(!target) return {prompt:'', displayPrompt:'', refs:[], textRefs:[], mentioned:false};
        return resolvePromptAuthoring(target, defaultImages, consumeDefault, context, sourceSettings || settings);
    },
    resolveFromNodeDraft({nodeId='', node=null, defaultImages=null, context=null, settings:sourceSettings=null}={}){
        const target = node || (nodeId ? nodes.find(item => item.id === nodeId) : null);
        if(!target) return {prompt:'', displayPrompt:'', refs:[], textRefs:[], mentioned:false};
        return resolvePromptAuthoringFromNodeDraft(target, defaultImages, context, sourceSettings || settings);
    },
});
