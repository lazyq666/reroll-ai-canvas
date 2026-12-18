/* Image Studio local repair. Drafts and recipes use original-image pixels. */
(function(){
    'use strict';
    const geometry = window.SmartCanvasModules.imageRepairGeometry;
    const $ = id => document.getElementById(`imageRepair${id}`);
    const clone = value => JSON.parse(JSON.stringify(value));
    const text = key => tr(`smart.repair.${key}`);
    const authoring = window.SmartCanvasModules.promptAuthoring;
    const binaryMaskVersion = 3;
    let session = null, gesture = null, frame = 0;
    function adjustable(s=session){return s?.recipe && s.recipe.version < binaryMaskVersion;}
    function currentMedia(s=session){ return nodes.find(node=>node.id===s?.nodeId)?.images?.[s?.imageIndex]; }
    function message(key){ if(session){session.message=key; $('Status').textContent=text(key);} }
    function control(id,value){ setImageStudioControlValue($(id),value); }
    function redraw(){ if(!frame) frame=requestAnimationFrame(()=>{frame=0;draw();}); }
    function promptText(){ return authoring.plainText($('Prompt')); }
    function baseReference(state=session){
        return {url:state.media.url,kind:'image',inputInstanceId:'repair-crop',name:text('originalLayer')};
    }
    function referenceLimit(state=session){ return Math.max(0,Number(state?.model?.capability.inputs?.image?.maximum||2)-2); }
    function addReference(item,{acceptedUpload=false}={}){
        const state=session;
        if(!state||state.busy||mediaKindForItem(item)!=='image')return null;
        const byIdentity=new Map();
        state.references.forEach(ref=>mentionMediaIdentityKeys(ref).forEach(key=>{
            if(!byIdentity.has(key))byIdentity.set(key,{ref});
        }));
        const existing=mentionReferenceStateForItem(byIdentity,item)?.ref;
        if(existing)return existing;
        if(!acceptedUpload&&state.references.length>=referenceLimit(state)){message('referenceLimit');return null;}
        const ref=window.SmartCanvasModules.referenceInstances.manual({...item,kind:'image',name:item.alias||item.name||tr('smart.kindImage')});
        state.references.push(ref);
        return ref;
    }
    function renderReferences(){
        const state=session;if(!state||state.recipe)return;
        const refs=[baseReference(state),...state.references];
        const signature=JSON.stringify([window.StudioI18n.lang(),state.references,state.busy]);
        if($('References').dataset.signature!==signature){
            $('References').dataset.signature=signature;
            $('References').innerHTML=refs.map((ref,index)=>{
                const label=trf('canvas.imageNumber',{number:index+1});
                return `<ic-reference-thumbnail kind="image" label="${escapeAttr(label)}" src="${escapeAttr(smartMediaPreviewUrl(ref,512))}" original-src="${escapeAttr(smartOriginalMediaUrl(ref))}" alt="${escapeAttr(ref.name||label)}" ${index&&!state.busy?'removable':''} remove-label="${escapeAttr(tr('smart.removeReference'))}" data-repair-reference="${index}"></ic-reference-thumbnail>`;
            }).join('');
            $('References').querySelectorAll('[removable]').forEach(thumb=>thumb.addEventListener('ic-remove',()=>{
                if(state!==session||state.busy)return;
                const ref=state.references[Number(thumb.dataset.repairReference)-1];
                state.references=state.references.filter(item=>item!==ref);
                $('Prompt').querySelectorAll('.mention-image-token').forEach(token=>{
                    if(token.dataset.inputInstanceId===ref.inputInstanceId)token.remove();
                });
                sync();saveDraft();redraw();
            }));
        }
        $('Prompt').querySelectorAll('.mention-image-token').forEach(token=>{
            const index=refs.findIndex(ref=>inputRefKey(ref)===inputRefKey(composerMentionTokenReference(token)));
            if(index<0)return;
            const label=trf('canvas.imageNumber',{number:index+1});
            token.dataset.name=label;
            const element=composerMentionTokenLabelElement(token);
            if(element)element.textContent=label;
            if(!token.querySelector('img'))token.insertAdjacentHTML('afterbegin',mentionTokenMediaHtml(refs[index],'image'));
        });
        bindSmartPreviewImageFallbacks($('References'));
        bindSmartPreviewImageFallbacks($('Prompt'));
    }
    async function uploadReferences(files){
        const state=session;if(!state||state.busy)return;
        const images=files.filter(file=>file.type.startsWith('image/'));
        if(images.length!==files.length){message('imagesOnly');return;}
        if(state.references.length+images.length>referenceLimit(state)){message('referenceLimit');return;}
        state.uploading=(state.uploading||0)+1;sync();
        try {
            const result=await uploadReferenceFiles(images);
            if(session!==state)return;
            if(!result || !result.files?.length || result.failed_count || result.clientFailures)message('referenceUploadFailed');
            for(const item of result?.files||[])addReference(item,{acceptedUpload:true});
            sync();saveDraft();redraw();
        } finally {state.uploading--;if(session===state)sync();}
    }
    function busy(value){
        if(!session) return;
        session.busy=value;
        $('Prompt').readOnly=value;
        $('CompareHandle').setAttribute('aria-disabled',String(value));
        $('Editor').querySelectorAll('ic-select,ic-slider,ic-number-input,ic-textarea,ic-button,ic-icon-button,ic-switch,ic-generation-settings-picker').forEach(el=>{
            el.disabled=value;el.toggleAttribute('disabled',value);
        });
        if(!value) sync();
    }
    function validSource(s){ return currentMedia(s)?.url===s.expectedUrl; }
    function draftKey(s){ return String(s.media.media_id||s.media.output_media_id||s.media.url); }
    function sameDraft(a,b){
        const stable=value=>value && typeof value==='object' ? (Array.isArray(value)?value.map(stable):Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]))) : value;
        return JSON.stringify(stable(a??null))===JSON.stringify(stable(b??null));
    }
    function saveDraft(){
        const s=session;
        if(!s || s.busy || !s.source || !validSource(s)) return false;
        if(s.recipe && !adjustable(s)) return true;
        const node=nodes.find(n=>n.id===s.nodeId);
        if(!s.recipe && !sameDraft(node.localRepairDrafts?.[draftKey(s)],s.savedDraft)){
            s.draftConflict=true;message('draftChanged');return false;
        }
        const draft=s.recipe
            ? {version:1,expectedUrl:s.expectedUrl,transform:s.recipe.transform,feather:s.recipe.feather,recipeVersion:s.recipe.version}
            : {version:1,width:s.width,height:s.height,strokes:s.strokes,prompt:promptText(),promptHtml:$('Prompt').innerHTML,references:s.references,model:s.model?.id||s.savedDraft?.model||'',modelIdentity:s.model?{provider_id:s.model.provider_id,model:s.model.model}:s.savedDraft?.modelIdentity||null,count:s.count||1,...(s.savedDraft?.agentPrepared?{agentPrepared:true}:{})};
        const field=s.recipe?'localRepairAdjustmentDrafts':'localRepairDrafts';
        window.SmartCanvasModules.canvasMutation.update({nodeId:node.id,mutate:target=>{
            target[field]={...(target[field]||{}),[draftKey(s)]:clone(draft)};
        },options:{render:false,select:false}});
        window.SmartCanvasModules.canvasPersistence.schedule();
        s.savedDraft=clone(draft);
        return true;
    }
    async function loadImage(media){
        const raw=smartOriginalMediaUrl(media);
        const urls=[displayMediaUrl({url:raw}),proxiedMediaUrl({url:raw})].filter(Boolean);
        for(const url of [...new Set(urls)]){
            try { return await new Promise((resolve,reject)=>{
                const img=new Image(); img.crossOrigin='anonymous';
                img.onload=()=>img.naturalWidth?resolve(img):reject(new Error(text('loadFailed')));
                img.onerror=()=>reject(new Error(text('loadFailed'))); img.src=url;
            }); } catch(error){ if(url===urls.at(-1)) throw error; }
        }
        throw new Error(text('loadFailed'));
    }
    async function repairModels(){
        return (await Promise.all(aiProcessorModelEntries('image').map(async entry=>{
            try {
                const capability=await window.SmartCanvasModules.modelCapabilities.load(entry.provider_id,entry.model,'image.edit');
                if(capability.support_state!=='supported' || !capability.media_contract?.supports_binary_mask || Number(capability.inputs?.image?.maximum||0)<2)return null;
                return {...entry,capability};
            } catch(_error){return null;}
        }))).filter(Boolean);
    }
    function storedModel(models,draft){
        const identity=draft?.modelIdentity;
        return models.find(entry=>identity ? entry.provider_id===identity.provider_id && entry.model===identity.model : entry.id===draft?.model);
    }
    async function chooseModel(id){
        const s=session;
        s.model=s.models.find(model=>model.id===id)||null;
        if(!s.model){message('noModels');sync();return;}
        s.maximumCount=Math.min(8,window.SmartCanvasModules.modelCapabilities.outputCountMaximum(s.model.capability,1));
        s.count=Math.max(1,Math.min(s.maximumCount,Math.round(Number(s.count)||1)));
        $('Model').querySelector('[slot="start"]').innerHTML=smartModelVendorIconMarkup(s.model.model,s.model.provider_id,s.model.provider_name);
        $('Model').syncModelPickerTrigger?.();
        sync(); saveDraft();
    }
    function syncSelect(id,options,value){
        const select=$(id),markup=options.map(option=>`<option value="${escapeAttr(option.value)}">${escapeHtml(option.label)}</option>`).join('')+'<ic-icon name="expand" size="small" slot="expand-icon" aria-hidden="true"></ic-icon>';
        if(select.dataset.options!==markup){select.innerHTML=markup;select.dataset.options=markup;select.syncOptions?.();}
        control(id,String(value));
    }
    function sync(){
        const s=session; if(!s) return;
        $('Authoring').hidden=Boolean(s.recipe);
        $('Adjustment').hidden=!s.recipe;
        $('CompareHandle').hidden=!s.recipe||!s.compare;
        $('CompareHandle').setAttribute('aria-disabled',String(s.busy));
        const heading=adjustable(s)?'adjust':'title';
        $('Heading').textContent=text(heading);
        $('Heading').setAttribute('data-i18n',`smart.repair.${heading}`);
        $('Generate').disabled=Boolean(s.busy||s.uploading||!s.source||!geometry.selectionPresent(s.strokes)||!s.model||!promptText().trim()||s.references.length>referenceLimit(s));
        $('PatchControls').hidden=!adjustable(s);
        $('Save').hidden=!adjustable(s);
        $('Undo').disabled=Boolean(s.busy||!s.strokes.length);
        if(!s.recipe){
            renderReferences();
            if(s.model&&s.references.length>referenceLimit(s))message('referenceLimit');
            else if(s.message==='referenceLimit')message('selectHint');
            syncSelect('Count',Array.from({length:s.maximumCount||1},(_,index)=>({value:index+1,label:trf('smart.repair.countLabel',{count:index+1})})),s.count||1);
        } else if(adjustable(s)){
            const box=s.recipe.transform;
            $('Scale').setAttribute('max',String(Math.floor(Math.min(2,Math.sqrt(40000000/(s.recipe.crop.width*s.recipe.crop.height)),30000/Math.max(s.recipe.crop.width,s.recipe.crop.height))*100)));
            control('X',box.x); control('Y',box.y);
            control('Scale',Math.round(box.width/s.recipe.crop.width*100));
            $('Scale').setAttribute('value-text',`${Math.round(box.width/s.recipe.crop.width*100)}%`);
            const maxFeather=Math.floor(Math.min(box.width,box.height));
            $('Feather').setAttribute('max',String(Math.max(1,maxFeather)));
            $('Feather').disabled=Boolean(s.busy||!maxFeather);
            control('Feather',s.recipe.feather);
            $('Feather').setAttribute('value-text',`${Math.round(s.recipe.feather)} px`);
            $('Save').disabled=Boolean(s.busy||!s.patch||(!s.dirty&&!s.unsynced));
        }
        if(s.recipe){
            $('Psd').disabled=Boolean(s.busy||!s.patch);
            $('New').disabled=Boolean(s.busy||!s.patch);
            setImageStudioToggleState($('Compare'),s.compare);
        }
    }
    function paintCover(ctx,img,x,y,w,h){
        const scale=Math.max(w/img.naturalWidth,h/img.naturalHeight);
        const sw=w/scale,sh=h/scale;
        ctx.drawImage(img,(img.naturalWidth-sw)/2,(img.naturalHeight-sh)/2,sw,sh,x,y,w,h);
    }
    function patchPreview(s,scale){
        const box=s.recipe.transform;
        scale=Math.min(scale,4096/Math.max(box.width,box.height));
        const w=Math.max(1,Math.round(box.width*scale)),h=Math.max(1,Math.round(box.height*scale));
        const key=[w,h,s.recipe.feather].join(':');
        if(s.patchCache?.key===key) return s.patchCache.canvas;
        const canvas=document.createElement('canvas'); canvas.width=w;canvas.height=h;
        const ctx=canvas.getContext('2d');
        if(s.recipe.preserve_geometry)ctx.drawImage(s.patch,0,0,w,h);
        else paintCover(ctx,s.patch,0,0,w,h);
        const data=ctx.getImageData(0,0,w,h),alpha=geometry.featherAlpha(w,h,s.recipe.feather*scale);
        for(let i=0;i<alpha.length;i++) data.data[i*4+3]=Math.floor(data.data[i*4+3]*alpha[i]/255);
        ctx.putImageData(data,0,0);s.patchCache={key,canvas};return canvas;
    }
    function draw(){
        const s=session;if(!s?.source) return;
        const viewport=$('Frame').parentElement;
        s.view=gesture?.view||{x:0,y:0,width:s.width,height:s.height};
        const view=s.view,fit=Math.min(viewport.clientWidth/view.width,viewport.clientHeight/view.height,1);
        // Rerasterize from the source as details are enlarged, with bounded preview memory.
        const scale=Math.min(1,Math.min(4096,1600*Math.max(1,s.zoom))/Math.max(view.width,view.height));
        const canvas=$('Canvas'); canvas.width=Math.max(1,Math.round(view.width*scale));canvas.height=Math.max(1,Math.round(view.height*scale));
        canvas.style.width=`${Math.max(1,view.width*fit)}px`;canvas.style.height=`${Math.max(1,view.height*fit)}px`;
        const ctx=canvas.getContext('2d');ctx.translate(-view.x*scale,-view.y*scale);ctx.drawImage(s.source,0,0,s.width*scale,s.height*scale);
        if(s.recipe){
            if(s.patch){
                ctx.save();
                if(s.compare){ctx.beginPath();ctx.rect(s.width*scale*s.comparePos/100,0,s.width*scale,s.height*scale);ctx.clip();}
                if(adjustable(s)){
                    const box=s.recipe.transform;
                    ctx.drawImage(patchPreview(s,scale),box.x*scale,box.y*scale,box.width*scale,box.height*scale);
                    if(!s.compare){ctx.strokeStyle='#a5a5a5';ctx.lineWidth=1;ctx.setLineDash([6,4]);ctx.strokeRect(box.x*scale,box.y*scale,box.width*scale,box.height*scale);}
                } else ctx.drawImage(s.patch,0,0,s.width*scale,s.height*scale);
                ctx.restore();
            }
        } else {
            ctx.save();ctx.scale(scale,scale);
            geometry.paintSelection(ctx,s.strokes,'rgba(255,80,64,.65)');
            ctx.restore();
        }
    }
    async function open({nodeId,imageIndex=0,fresh=false}={}){
        const media=nodes.find(n=>n.id===nodeId)?.images?.[imageIndex];
        if(!media?.url || mediaKindForItem(media)!=='image') return;
        if(session) saveDraft();
        gesture=null;
        $('Frame').style.transform='';
        $('Frame').style.setProperty('--compare-pos','50%');
        $('CompareHandle').setAttribute('aria-valuenow','50');
        openImageEditor(nodeId,imageIndex);
        setImageEditMode('preview');
        const savedDraft=nodes.find(n=>n.id===nodeId)?.localRepairDrafts?.[String(media.media_id||media.output_media_id||media.url)];
        const s=session={nodeId,imageIndex,media:clone(media),savedDraft:savedDraft?clone(savedDraft):null,expectedUrl:media.url,strokes:[],references:[],redo:[],tool:'brush',busy:false,recipe:!fresh&&!savedDraft?.agentPrepared&&media.local_repair?clone(media.local_repair):null,compare:false,comparePos:50,dirty:false,models:[],count:1,zoom:1,panX:0,panY:0};
        if(promptQuickTargetEl===$('Prompt'))closeMentionPicker();
        delete $('References').dataset.signature;
        setImageStudioToggleState($('Brush'),true);setImageStudioToggleState($('Rectangle'),false);
        imageEditMode='local-repair';imageEditModeTouched=true;
        imageEditModal.classList.add('local-repair-mode');$('Editor').hidden=false;
        message('loading');busy(true);
        try {
            s.source=await loadImage(s.recipe?.source||media);
            if(session!==s) return;
            s.width=s.source.naturalWidth;s.height=s.source.naturalHeight;
            if(s.width*s.height>8192**2 || Math.max(s.width,s.height)>30000)throw new Error(text('tooLarge'));
            if(s.recipe){
                if(s.recipe.width!==s.width||s.recipe.height!==s.height)throw new Error(text('sourceChanged'));
                s.patch=await loadImage(adjustable(s)?s.recipe.patch:media);
                if(session!==s)return;
                if(adjustable(s)){
                    const draft=nodes.find(n=>n.id===nodeId)?.localRepairAdjustmentDrafts?.[draftKey(s)];
                    if(draft?.version===1&&draft.expectedUrl===s.expectedUrl){
                        s.dirty=JSON.stringify(s.recipe.transform)!==JSON.stringify(draft.transform)||s.recipe.feather!==draft.feather||s.recipe.version!==(draft.recipeVersion||1);
                        s.recipe.version=draft.recipeVersion||1;
                        s.recipe.transform=clone(draft.transform);s.recipe.feather=draft.feather;
                    }
                    if(s.recipe.version===1){s.recipe.version=2;s.recipe.feather*=2;s.dirty=true;}
                    message('adjustHint');
                } else {
                    message('saved');
                }
            } else {
                if(Math.max(s.width,s.height)>8*Math.min(s.width,s.height)){message('aspectLimit');return;}
                const draft=nodes.find(n=>n.id===nodeId)?.localRepairDrafts?.[draftKey(s)];
                if(draft?.version===1&&draft.width===s.width&&draft.height===s.height){s.strokes=clone(draft.strokes||[]);s.count=draft.count||1;}
                s.references=clone(draft?.references||[]);
                $('Prompt').innerHTML=structuredPromptEditorHtml(draft?.promptHtml,draft?.prompt||'');
                let presetsFailed=false;
                try {
                    const response=await fetch('/api/prompt-optimization-settings',{signal:AbortSignal.timeout(15000)});
                    if(!response.ok)throw new Error('settings');
                    s.presets=(await response.json()).repair||{};
                } catch(_error){s.presets={};presetsFailed=true;}
                if(session!==s)return;
                renderPresets();
                s.models=await repairModels();
                if(session!==s)return;
                const modelMemory=window.SmartCanvasModules.generationSettings?.modelMemory;
                const draftModel=storedModel(s.models,draft);
                const usableDraftModel=draftModel && (draft?.agentPrepared || !modelMemory?.isAvoided?.('image', draftModel.provider_id, draftModel.model))
                    ? draftModel
                    : null;
                const model=usableDraftModel || (draft?.agentPrepared ? null : (modelMemory?.pickEntry?.({
                    entries:s.models,
                    scope:'local-repair',
                    kind:'image',
                    preferredFinder:typeof smartPreferredDefaultImageEntry==='function'?smartPreferredDefaultImageEntry:null
                }) || s.models[0]));
                $('Model').innerHTML=s.models.map(entry=>`<option value="${escapeAttr(entry.id)}" ${smartModelPickerOptionAttributes(entry.model,entry.provider_id,entry.provider_name)}>${escapeHtml(entry.name||entry.model)}</option>`).join('')+'<span slot="start" aria-hidden="true"></span><ic-icon name="expand" size="small" slot="expand-icon" aria-hidden="true"></ic-icon>';
                $('Model').syncOptions?.();control('Model',model?.id||'');
                await chooseModel(model?.id||'');
                message(model?(presetsFailed?'presetsFailed':'selectHint'):'noModels');
            }
        } catch(error){if(session===s)message(error.message===text('tooLarge')?'tooLarge':error.message===text('sourceChanged')?'sourceChanged':'loadFailed');}
        finally {if(session===s){busy(false);sync();redraw();}}
    }
    function renderPresets(){
        $('Presets').replaceChildren(...window.SmartCanvasModules.imageRepairPresets.keys.map(key=>{
            const tag=document.createElement('ic-button');tag.setAttribute('size','s');tag.setAttribute('hierarchy','secondary');
            tag.setAttribute('data-i18n',`smart.repair.preset.${key}`);tag.textContent=text(`preset.${key}`);tag.dataset.preset=key;
            tag.addEventListener('click',()=>{
                if(!session||session.busy)return;
                control('Prompt',window.SmartCanvasModules.imageRepairPresets.prompt(session.presets,key));sync();saveDraft();
            });return tag;
        }));
    }
    function reset(){
        if(!session)return;
        if(promptQuickTargetEl===$('Prompt'))closeMentionPicker();
        saveDraft();session=null;gesture=null;comparePointer=null;
        $('Editor').hidden=true;imageEditModal.classList.remove('local-repair-mode');
    }
    function point(event,clipped=true){
        const rect=$('Canvas').getBoundingClientRect();
        const view=gesture?.view||session.view||{x:0,y:0,width:session.width,height:session.height};
        const x=view.x+(event.clientX-rect.left)*view.width/rect.width,y=view.y+(event.clientY-rect.top)*view.height/rect.height;
        return clipped?{x:Math.max(0,Math.min(session.width,x)),y:Math.max(0,Math.min(session.height,y))}:{x,y};
    }
    function adjusted(){
        const s=session; const box=s.recipe.transform;
        box.x=Math.max(1-box.width,Math.min(s.width-1,Math.round(box.x)));
        box.y=Math.max(1-box.height,Math.min(s.height-1,Math.round(box.y)));
        s.recipe.feather=Math.min(Math.floor(Math.min(box.width,box.height)),Math.max(0,Math.round(s.recipe.feather)));
        s.dirty=true;sync();redraw();
    }
    $('Frame').parentElement.addEventListener('wheel',event=>{
        const s=session;if(!s?.source)return;
        event.preventDefault();event.stopPropagation();
        // Keep the projection fixed throughout drawing and comparison drags.
        if(s.busy||gesture||comparePointer!==null||!event.deltaY)return;
        const zoom=Math.max(.15,Math.min(6,s.zoom*(event.deltaY<0?1.12:1/1.12)));
        const factor=zoom/s.zoom;
        const rect=$('Frame').getBoundingClientRect();
        s.panX+=(event.clientX-rect.left-rect.width/2)*(1-factor);
        s.panY+=(event.clientY-rect.top-rect.height/2)*(1-factor);
        s.zoom=zoom;
        $('Frame').style.transform=`translate(${s.panX}px,${s.panY}px) scale(${zoom})`;
        redraw();
    },{passive:false});
    $('Canvas').addEventListener('pointerdown',event=>{
        const s=session;if(!s?.source||s.busy||event.button!==0||(s.recipe&&!adjustable(s)))return;
        if(!s.recipe&&s.strokes.length>=64){message('selectionLimit');return;}
        event.preventDefault();$('Canvas').focus({preventScroll:true});$('Canvas').setPointerCapture(event.pointerId);
        const p=point(event,false);
        if(s.recipe){gesture={id:event.pointerId,start:p,box:clone(s.recipe.transform)};}
        else {
            s.redo=[];const stroke={tool:s.tool,size:Number($('BrushSize').value)||42,points:[point(event)]};s.strokes.push(stroke);
            gesture={id:event.pointerId,stroke,view:clone(s.view)};sync();redraw();
        }
    });
    $('Canvas').addEventListener('pointermove',event=>{
        if(!session||session.busy)return;
        if(!gesture){$('Canvas').style.cursor=adjustable()?'move':session.recipe?'default':'crosshair';return;}
        if(gesture.id!==event.pointerId)return;
        const p=point(event,!session.recipe);
        if(session.recipe){session.recipe.transform={...gesture.box,x:gesture.box.x+p.x-gesture.start.x,y:gesture.box.y+p.y-gesture.start.y};adjusted();}
        else {
            if(gesture.stroke.tool==='rectangle')gesture.stroke.points[1]=p;
            else if(gesture.stroke.points.length<512)gesture.stroke.points.push(p);
            sync();redraw();
        }
    });
    const end=event=>{if(!gesture)return;gesture=null;if($('Canvas').hasPointerCapture(event.pointerId))$('Canvas').releasePointerCapture(event.pointerId);saveDraft();redraw();};
    $('Canvas').addEventListener('pointerup',end);$('Canvas').addEventListener('pointercancel',end);
    $('Canvas').addEventListener('keydown',event=>{
        if(!session||session.busy)return;
        if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='z'&&!session.recipe){event.preventDefault();event.stopPropagation();undo(event.shiftKey);return;}
        if(!adjustable())return;
        const delta={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[event.key];
        if(delta){event.preventDefault();event.stopPropagation();session.recipe.transform.x+=delta[0]*(event.shiftKey?10:1);session.recipe.transform.y+=delta[1]*(event.shiftKey?10:1);adjusted();saveDraft();}
    });
    function undo(redo=false){
        if(!session||session.recipe||session.busy)return;
        const from=redo?session.redo:session.strokes,to=redo?session.strokes:session.redo;
        if(from.length)to.push(from.pop());sync();redraw();saveDraft();
    }
    $('Undo').addEventListener('click',()=>undo());
    $('Clear').addEventListener('click',()=>{if(session&&!session.busy){session.strokes=[];session.redo=[];sync();redraw();saveDraft();}});
    ['Brush','Rectangle'].forEach(id=>$(id).addEventListener('click',()=>{session.tool=id.toLowerCase();setImageStudioToggleState($('Brush'),id==='Brush');setImageStudioToggleState($('Rectangle'),id==='Rectangle');}));
    $('Model').addEventListener('change',()=>void chooseModel($('Model').value));
    $('Count').addEventListener('change',()=>{
        if(!session||session.busy)return;
        session.count=Math.max(1,Math.min(session.maximumCount||1,Math.round(Number($('Count').value)||1)));sync();saveDraft();
    });
    authoring.bindEditor($('Prompt'),{
        node:()=>nodes.find(node=>node.id===session?.nodeId),
        container:$('Composer'),
        references:()=>session?[baseReference(),...session.references]:[],
        accepts:item=>mediaKindForItem(item)==='image',
        onReference:addReference,
        onChange:()=>{if(session&&!session.busy){sync();saveDraft();}},
        onFiles:uploadReferences,
        onSubmit:()=>{if(!$('Generate').disabled)void generate();}
    });
    $('Prompt').addEventListener('change',()=>{sync();saveDraft();});
    $('Upload').addEventListener('click',()=>{if(session&&!session.busy){$('Files').value='';$('Files').click();}});
    $('Files').addEventListener('change',()=>void uploadReferences([...$('Files').files]));
    ['X','Y'].forEach(id=>$(id).addEventListener('change',()=>{if(adjustable()){const value=Number($(id).value);if(Number.isFinite(value)){session.recipe.transform[id.toLowerCase()]=value;adjusted();saveDraft();}}}));
    $('Scale').addEventListener('input',()=>{if(adjustable()){session.recipe.transform=geometry.scaled(session.recipe.crop,Number($('Scale').value)/100,session.recipe.transform);adjusted();}});
    $('Feather').addEventListener('input',()=>{if(adjustable()){session.recipe.feather=Number($('Feather').value);adjusted();}});
    ['Scale','Feather'].forEach(id=>$(id).addEventListener('change',saveDraft));
    $('Reset').addEventListener('click',()=>{if(adjustable()){session.recipe.transform=clone(session.recipe.crop);session.recipe.feather=Math.round(Math.min(session.recipe.crop.width,session.recipe.crop.height)*.06);adjusted();saveDraft();}});
    $('Compare').addEventListener('click',()=>{session.compare=!session.compare;sync();redraw();});
    $('New').addEventListener('click',async()=>{const s=session;if(await save())void open({nodeId:s.nodeId,imageIndex:s.imageIndex,fresh:true});});
    function setComparePosition(value){
        if(!session?.compare||session.busy)return;
        session.comparePos=Math.max(0,Math.min(100,value));
        $('Frame').style.setProperty('--compare-pos',`${session.comparePos}%`);
        $('CompareHandle').setAttribute('aria-valuenow',String(Math.round(session.comparePos)));
        redraw();
    }
    let comparePointer=null;
    function moveCompare(event){
        const rect=$('Canvas').getBoundingClientRect();
        setComparePosition((event.clientX-rect.left)/Math.max(1,rect.width)*100);
    }
    $('CompareHandle').addEventListener('pointerdown',event=>{
        if(!session?.compare||session.busy||event.button!==0)return;
        event.preventDefault();event.stopPropagation();
        comparePointer=event.pointerId;$('CompareHandle').focus({preventScroll:true});
        $('CompareHandle').setPointerCapture(event.pointerId);moveCompare(event);
    });
    $('CompareHandle').addEventListener('pointermove',event=>{
        if(comparePointer!==event.pointerId)return;
        event.preventDefault();event.stopPropagation();moveCompare(event);
    });
    for(const type of ['pointerup','pointercancel','lostpointercapture'])$('CompareHandle').addEventListener(type,event=>{
        if(comparePointer!==event.pointerId)return;
        event.stopPropagation();comparePointer=null;
        if($('CompareHandle').hasPointerCapture(event.pointerId))$('CompareHandle').releasePointerCapture(event.pointerId);
    });
    $('CompareHandle').addEventListener('keydown',event=>{
        if(!session?.compare||session.busy)return;
        const value={ArrowLeft:session.comparePos-(event.shiftKey?10:1),ArrowRight:session.comparePos+(event.shiftKey?10:1),Home:0,End:100}[event.key];
        if(value===undefined)return;
        event.preventDefault();event.stopPropagation();setComparePosition(value);
    });
    function blob(canvas){return new Promise((resolve,reject)=>canvas.toBlob(result=>result?resolve(result):reject(new Error(text('loadFailed'))),'image/png'));}
    async function submitRepair(s,prompt,{references=[],onPrepared=null,onAccepted=null,requestId='',guard=null}={}){
        const check=()=>{
            if(!validSource(s))throw new Error(text('sourceChanged'));
            guard?.();
        };
        check();
        const maskCanvas=document.createElement('canvas');
        if(!geometry.rasterizeMask(maskCanvas,s.width,s.height,s.strokes))throw new Error(text('selectRegion'));
        const mask=await uploadCroppedBlob(await blob(maskCanvas),'repair-mask.png');
        if(!mask?.url)throw new Error(text('failed'));
        let source={url:smartOriginalMediaUrl(s.media),name:s.media.name||'',natural_w:s.width,natural_h:s.height};
        if(!/^\/(assets|api\/storage-files)\//.test(source.url)){
            const original=document.createElement('canvas');original.width=s.width;original.height=s.height;original.getContext('2d').drawImage(s.source,0,0);
            const uploaded=await uploadCroppedBlob(await blob(original),'repair-source.png');if(!uploaded?.url)throw new Error(text('failed'));source={...source,url:uploaded.url};
        }
        check();
        const recipe={version:binaryMaskVersion,source,mask:{url:mask.url},width:s.width,height:s.height};
        const settings={engine:'api',apiKind:'image',provider_id:s.model.provider_id,model:s.model.model,count:s.count||1,outputFormat:''};
        return window.SmartCanvasModules.generationRun.processor({
            nodeId:s.nodeId,imageIndex:s.imageIndex,input:source,width:s.width,height:s.height,
            references,
            prompt:[prompt,...(references.length?[text('referenceInstruction')]:[])].join('\n\n'),runSettings:settings,localRepair:recipe,
            onPrepared,onAccepted,agentRepairRequestId:requestId,validateSource:check
        });
    }
    // Agent execution uses the same binary mask and processor as the Generate button.
    async function runDraft({nodeId,requestId,repair,onAccepted}={}){
        const editingSource=session?.nodeId===nodeId && session.imageIndex===repair.image_index;
        if(editingSource && (session.busy||session.uploading||gesture))throw new Error(text('draftChanged'));
        const editor=document.createElement('div');
        editor.innerHTML=structuredPromptEditorHtml(repair.draft.promptHtml,repair.draft.prompt);
        if(editingSource && !session.recipe){
            const current=authoring.resolveEditor({editor:$('Prompt'),references:[baseReference(),...session.references]});
            const saved=authoring.resolveEditor({editor,references:[baseReference(),...(repair.draft.references||[])]});
            const identities=value=>value.refs.map(ref=>[inputRefKey(ref),ref.url]);
            if(current.prompt!==saved.prompt||!sameDraft(identities(current),identities(saved)))throw new Error(text('draftChanged'));
        }
        await window.SmartCanvasModules.canvasPersistence.synced({forGeneration:true});
        const media=nodes.find(n=>n.id===nodeId)?.images?.[repair.image_index];
        const guard=()=>{
            const node=nodes.find(n=>n.id===nodeId);
            if(node?.images?.[repair.image_index]?.url!==repair.source_url)throw new Error(text('sourceChanged'));
            if(!sameDraft(node?.localRepairDrafts?.[repair.draft_key],repair.draft))throw new Error(text('draftChanged'));
            if(nodes.some(n=>n.agentRepairRequestId===requestId))throw new Error(text('alreadySubmitted'));
        };
        guard();
        const draft=clone(repair.draft),source=await loadImage(media);
        if(source.naturalWidth!==repair.width||source.naturalHeight!==repair.height)throw new Error(text('sourceChanged'));
        const models=await repairModels(),model=storedModel(models,draft);
        if(!model)throw new Error(text('noModels'));
        const s={nodeId,imageIndex:repair.image_index,media:clone(media),expectedUrl:repair.source_url,source,width:repair.width,height:repair.height,strokes:draft.strokes,model,count:draft.count||1};
        if(s.count>window.SmartCanvasModules.modelCapabilities.outputCountMaximum(model.capability,1))throw new Error(text('settingsChanged'));
        if(!geometry.selectionPresent(s.strokes)||!String(draft.prompt||'').trim())throw new Error(text('selectHint'));
        guard();
        const authoringState=authoring.resolveEditor({editor,references:[baseReference(s),...(draft.references||[])]});
        if(authoringState.refs.length-1>referenceLimit(s))throw new Error(text('referenceLimit'));
        return submitRepair(s,authoringState.prompt,{references:authoringState.refs.slice(1),requestId,guard,onAccepted});
    }
    async function generate(){
        const s=session;if(!s||!geometry.selectionPresent(s.strokes)||!s.model||s.busy||s.uploading)return;
        if(!validSource(s)){message('sourceChanged');return;}
        const authoringState=authoring.resolveEditor({editor:$('Prompt'),references:[baseReference(s),...s.references]});
        const prompt=authoringState.prompt;
        if(!prompt)return;
        if(authoringState.refs.length-1>referenceLimit(s)){message('referenceLimit');return;}
        if(!saveDraft())return;
        busy(true);message('submitting');
        try {
            await submitRepair(s,prompt,{
                references:clone(authoringState.refs.slice(1)),
                onPrepared:({nodes:outputs})=>{
                    window.SmartCanvasModules.generationSettings?.modelMemory?.rememberSelection?.({
                        scope:'local-repair',
                        kind:'image',
                        provider_id:s.model.provider_id,
                        model:s.model.model,
                        confirmed:false
                    });
                    if(session!==s) return;
                    void window.SmartCanvasModules.imageStudio.close({
                        reason:'accepted',
                        reveal:{sourceNodeId:s.nodeId,nodeIds:outputs.map(output=>output.id)}
                    });
                }
            });
            if(session===s)message('failed');
        } catch(error){
            window.SmartCanvasModules.generationSettings?.modelMemory?.recordFailure?.({
                scope:'local-repair',
                kind:'image',
                provider_id:s.model?.provider_id || '',
                model:s.model?.model || '',
                error
            });
            if(session===s)message(['sourceChanged','selectRegion','binaryMask','maskDimensions','opaqueRequired','aspectLimit'].find(key=>error.message===text(key))||'failed');
        }
        finally {if(session===s)busy(false);}
    }
    async function save(){
        const s=session;if(!s?.recipe||s.busy)return false;
        if(!validSource(s)){message('conflict');return false;}
        busy(true);message('saving');
        try {
            const persistence=window.SmartCanvasModules.canvasPersistence;
            await persistence.save();if(!await persistence.synced({timeout:30000}))throw new Error('sync');
            if(!s.dirty){s.unsynced=false;if(session===s)message('saved');return true;}
            const response=await fetch(`/api/canvases/${encodeURIComponent(canvasId)}/image-repairs/${encodeURIComponent(s.nodeId)}/render`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({image_index:s.imageIndex,expected_url:s.expectedUrl,transform:s.recipe.transform,feather:s.recipe.feather,recipe_version:s.recipe.version})});
            if(!response.ok)throw new Error(response.status===409?'conflict':'save');
            const data=await response.json();if(!validSource(s))throw new Error('conflict');
            window.SmartCanvasModules.canvasMutation.update({nodeId:s.nodeId,mutate:node=>{
                const old=node.images[s.imageIndex];
                node.images[s.imageIndex]={...data.image,outputId:old.outputId,generatedResult:old.generatedResult};
                if(node.localRepairAdjustmentDrafts)delete node.localRepairAdjustmentDrafts[draftKey(s)];
            },options:{select:false}});
            s.expectedUrl=data.image.url;s.media=clone(data.image);s.recipe=clone(data.image.local_repair);s.dirty=false;s.unsynced=true;
            await persistence.save();if(!await persistence.synced({timeout:30000}))throw new Error('sync');
            s.unsynced=false;if(session===s)message('saved');return true;
        } catch(error){if(session===s)message(error.message==='conflict'?'conflict':'saveFailed');return false;}
        finally {if(session===s)busy(false);}
    }
    async function downloadPsd(){
        const s=session;if(!s?.recipe||s.busy||!await save()||session!==s)return;
        busy(true);message('exporting');
        try {
            const response=await fetch(`/api/canvases/${encodeURIComponent(canvasId)}/image-repairs/${encodeURIComponent(s.nodeId)}/psd`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({image_index:s.imageIndex,source_name:text('originalLayer'),patch_name:text('patchLayer')})});
            if(!response.ok||!response.headers.get('content-type')?.startsWith('image/vnd.adobe.photoshop'))throw new Error('export');
            const file=await response.blob(),url=URL.createObjectURL(file),link=document.createElement('a');link.href=url;link.download='repair.psd';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
            if(session===s)message(adjustable(s)?'adjustHint':'saved');
        } catch(_error){if(session===s)message('exportFailed');}
        finally {if(session===s)busy(false);}
    }
    $('Generate').addEventListener('click',()=>void generate());$('Save').addEventListener('click',()=>void save());$('Psd').addEventListener('click',()=>void downloadPsd());
    new ResizeObserver(redraw).observe($('Frame').parentElement);
    function translate(){if(session){$('Status').textContent=text(session.message||'selectHint');sync();redraw();}}
    window.addEventListener('studio-lang-change',translate);
    window.SmartCanvasModules.imageRepair=Object.freeze({open,reset,translate,runDraft});
})();
