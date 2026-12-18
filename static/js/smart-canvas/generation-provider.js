/*
 * Smart Canvas Generation Provider Module
 *
 * Routes resolved Prompt Authoring input and a Generation Settings snapshot to
 * one provider. The Interface always resolves to exactly one of:
 * completed {outputs}, pending {tasks}, or queued {signal}.
 */
let transientSmartCloudLinks = [];

function generationProviderCompleted(outputs, kind='image'){
    return {
        state:'completed',
        kind:kind || mediaKindForUrls(outputs || [], 'image'),
        outputs:resultMediaUrls(outputs || [])
    };
}
function generationProviderPending(tasks, kind='image'){
    return {
        state:'pending',
        kind,
        tasks:(tasks || []).filter(task => task?.taskId).map(task => ({...task, kind:task.kind || kind}))
    };
}
function generationProviderQueued(signal, kind='image'){
    return {
        state:'queued',
        kind:signal?.kind || kind,
        signal:{
            jimengPending:true,
            submitId:signal?.submitId || signal?.submit_id || '',
            kind:signal?.kind || kind,
            actorId:signal?.actorId || signal?.actor_id || '',
            queueInfo:signal?.queueInfo || signal?.queue_info || {},
            message:signal?.message || tr('smart.cloudQueued')
        }
    };
}
function generationProviderRunIdentity(context={},index=0){
    const operationId = String(context.operationId || '');
    const nodeIds = Array.isArray(context.nodeIds) ? context.nodeIds : [];
    const nodeId = String(nodeIds[index] || context.nodeId || '');
    return operationId ? {
        canvas_id:String(context.canvasId || canvasId || ''),
        node_id:nodeId,
        generation_operation_id:operationId,
        generation_request_index:index
    } : {};
}
function generationProviderWorkflowErrorMessage(code, fallback=''){
    const keys = {
        'generation.output_save_failed':'smart.workflowProgressSaveRetry',
        repair_model_unavailable:'smart.repair.noModels',
        repair_mask_dimensions:'smart.repair.maskDimensions',
        repair_result_dimensions:'smart.repair.resultDimensions',
        repair_mask_binary:'smart.repair.binaryMask',
        repair_mask_empty:'smart.repair.selectRegion',
        repair_base_opaque:'smart.repair.opaqueRequired',
        repair_aspect_mismatch:'smart.repair.aspectLimit'
    };
    const key = keys[String(code || '').split(':')[0].trim()];
    return key ? tr(key) : fallback || String(code || '');
}
async function generationProviderPostTask(endpoint, payload, context={}){
    if(context.localSubmission){
        return window.SmartCanvasModules.localGenerationSubmissions.post(endpoint, payload, context);
    }
    const response = await fetch(endpoint, {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify(payload)
    });
    if(!response.ok){
        const data = await response.clone().json().catch(() => null);
        const code = data?.detail?.code || data?.error?.code || data?.code || (typeof data?.detail === 'string' ? data.detail : '');
        const fallback = await smartResponseErrorMessage(response, tr('smart.errRunFailed'));
        const error = new Error(generationProviderWorkflowErrorMessage(code, fallback));
        error.status = response.status;
        error.code = code;
        throw error;
    }
    return response.json();
}
async function generationProviderPrepareApiImage(prompt, refs, runSettings, context={}){
    if(!runSettings.provider_id || !runSettings.model) throw new Error(tr('smart.errNoApiModel'));
    if(
        typeof smartCatalogHasSelection === 'function'
        && !smartCatalogHasSelection('image', runSettings.provider_id, runSettings.model)
    ){
        throw new Error(tr('smart.modelUnavailable'));
    }
    const capabilityModule = window.SmartCanvasModules.imageCapabilities;
    let capability = capabilityModule?.current?.(runSettings.provider_id, runSettings.model);
    const imageReferences = imageRefsOnly(refs, null);
    if(imageReferences.length !== (refs || []).length || imageReferences.some(ref => !String(ref.url).trim())){
        throw new Error(tr('smart.referenceImageUnavailable'));
    }
    const operation = imageReferences.length ? 'image.edit' : 'image.generate';
    const modelCapabilityModule = window.SmartCanvasModules.modelCapabilities;
    const modelCapability = modelCapabilityModule
        ? await modelCapabilityModule.load(runSettings.provider_id, runSettings.model, operation)
        : capability?.model_capability;
    const count = Math.max(1, Math.round(Number(runSettings.count || 1)));
    if(context.localRepair){
        const recipe = context.localRepair;
        if(modelCapability?.support_state !== 'supported' || !modelCapability.media_contract?.supports_binary_mask){
            throw new Error(tr('smart.repair.noModels'));
        }
        if(recipe.version !== 3 || !recipe.mask?.url || recipe.source?.url !== imageReferences[0]?.url){
            throw new Error(tr('smart.repair.sourceChanged'));
        }
        const validation = modelCapabilityModule.validate(modelCapability, {
            inputs:{text:1,image:imageReferences.length+1},parameters:{count},catalogRevision:modelCapability.catalog_revision
        });
        if(!validation.valid) throw new Error(modelCapabilityModule.validationMessage(validation, tr('smart.errRunFailed')));
        return {prompt,provider_id:runSettings.provider_id,model:runSettings.model,n:count,
            reference_images:imageReferences,catalog_revision:modelCapability.catalog_revision,local_repair:recipe};
    }
    if(modelCapability?.media_contract){
        capability = capabilityModule.clean({...modelCapability.media_contract,model_capability:modelCapability},runSettings.provider_id,runSettings.model);
    }
    const outputFormat = runSettings.outputFormat || '';
    const animated = outputFormat === 'gif';
    const resolvedOutput = animated ? {valid:true} : capabilityModule?.resolveForSubmission?.(
        runSettings,
        imageReferences,
        capability
    );
    const sizeValidation = resolvedOutput ||
        window.SmartCanvasModules.generationSettings?.validateImageSize?.(
            runSettings,
            {
                references:imageReferences,
                capability,
                allowAuto:
                    typeof isGptImageAutoSizeModel === 'function'
                    && isGptImageAutoSizeModel(runSettings.model)
            }
        );
    if(sizeValidation && !sizeValidation.valid){
        throw new Error(sizeValidation.reason?.startsWith('custom_size_') ? capabilityModule.customMessage(sizeValidation.reason, capability?.custom_size_limits) : tr('smart.errInvalidSize'));
    }
    const referenceAspectRatio = resolvedOutput?.automatic
        ? capabilityModule?.referenceAspectRatio?.(imageReferences) || ''
        : '';
    const [referenceWidth,referenceHeight] = referenceAspectRatio.split(':').map(Number);
    const referenceImages = imageReferences.map((reference,index) => (
        index === 0 && referenceAspectRatio
            ? {...reference,natural_w:referenceWidth,natural_h:referenceHeight}
            : reference
    ));
    const capabilityParameters = {count};
    const imageOptions = {};
    for(const field of modelCapabilityModule?.imageParameterOptions?.(modelCapability) || []){
        const definition = modelCapability.parameters[field];
        imageOptions[field] = runSettings[field] || (field === 'background' && runSettings.transparentPng ? 'transparent' : definition.default);
    }
    Object.assign(capabilityParameters,imageOptions);
    if(modelCapability?.parameters?.quality){
        capabilityParameters.quality = runSettings.quality || modelCapability.parameters.quality.default || 'auto';
    }
    if(resolvedOutput?.target_aspect_ratio) capabilityParameters.aspect_ratio = resolvedOutput.target_aspect_ratio;
    if(resolvedOutput?.custom_size) capabilityParameters.custom_size = resolvedOutput.custom_size;
    if(!animated && !resolvedOutput?.custom_size && runSettings.resolution) capabilityParameters.resolution_tier = String(runSettings.resolution).toUpperCase();
    if(outputFormat) capabilityParameters.output_format = outputFormat;
    if(animated) Object.assign(capabilityParameters, {
        frame_size:runSettings.frameSize || '512x512',
        frame_count:Number(runSettings.frameCount ?? 9),
        frame_duration_ms:Number(runSettings.frameDurationMs ?? 200)
    });
    if(outputFormat === 'svg') capabilityParameters.svg_model = runSettings.svgModel || modelCapability?.parameters?.svg_model?.default || '';
    if(runSettings.outputCompression !== '' && runSettings.outputCompression != null) capabilityParameters.output_compression = Number(runSettings.outputCompression);
    if(!imageOptions.background && capability?.supports_transparent_png === true && runSettings.transparentPng === true){
        capabilityParameters.transparent_png = true;
    }
    const catalogValidation = modelCapabilityModule?.validate?.(modelCapability, {
        inputs:{text:1,image:referenceImages.length},
        parameters:capabilityParameters,
        catalogRevision:modelCapability?.catalog_revision || ''
    });
    if(catalogValidation && !catalogValidation.valid){
        throw new Error(modelCapabilityModule.validationMessage(catalogValidation, tr('smart.errRunFailed')));
    }
    const payload = {
        prompt,
        provider_id:runSettings.provider_id,
        model:runSettings.model,
        size:animated ? capabilityParameters.frame_size : resolvedOutput?.custom_size || sizeForRun(runSettings, resolvedOutput?.target_aspect_ratio),
        size_mode:resolvedOutput?.custom_size ? 'custom' : 'standard',
        target_aspect_ratio:resolvedOutput?.target_aspect_ratio || '',
        reference_aspect_ratio:referenceAspectRatio,
        resolution_tier:animated || resolvedOutput?.custom_size ? '' : String(runSettings.resolution || '').toUpperCase(),
        quality:capabilityParameters.quality || 'auto',
        transparent_png:capabilityParameters.transparent_png === true,
        ...imageOptions,
        n:count,
        reference_images:referenceImages,
        catalog_revision:modelCapability?.catalog_revision || capability?.catalog_revision || ''
    };
    if(outputFormat) payload.output_format = outputFormat;
    if(animated) Object.assign(payload,{frame_count:capabilityParameters.frame_count,frame_duration_ms:capabilityParameters.frame_duration_ms});
    if(outputFormat === 'svg') payload.svg = {model:capabilityParameters.svg_model};
    if('output_compression' in capabilityParameters) payload.output_compression = capabilityParameters.output_compression;
    return payload;
}
async function generationProviderSubmitApiImage(prompt, refs, runSettings, context={}){
    const payload = await generationProviderPrepareApiImage(prompt, refs, runSettings, context);
    const submitted = await generationProviderPostTask('/api/canvas-image-tasks', {
        ...payload,
        ...generationProviderRunIdentity(context)
    }, context);
    const tasks = [{
        taskId:submitted.task_id,
        status:String(submitted.status || ''),
        actorId:submitted.actor_id || '',
        kind:'image',
        providerId:payload.provider_id,
        model:payload.model,
        nodeId:Array.isArray(context.nodeIds)
            ? String(context.nodeIds[0] || '')
            : String(context.nodeId || ''),
        generationBatchId:String(context.generationBatchId || ''),
        generationSlotIndex:0,
        generationSlotCount:payload.n,
        generationRequestIndex:0
    }].filter(task => task.taskId);
    if(!tasks.length) throw new Error(tr('smart.errRunFailed'));
    return generationProviderPending(tasks, 'image');
}
async function generationProviderPostVideoTask(payload, context={}){
    if(context.localSubmission){
        return generationProviderPostTask('/api/canvas-video-tasks', payload, context);
    }
    const body = JSON.stringify(payload);
    const post = endpoint => fetch(endpoint, {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body
    });
    let response = await post('/api/canvas-video-tasks');
    if(!response.ok && response.status === 404){
        response = await post('/api/canvas-video');
    }
    if(!response.ok){
        throw new Error(await smartResponseErrorMessage(response, tr('smart.errRunFailed')));
    }
    return response.json();
}
async function generationProviderSubmitVideo(prompt, refs, runSettings, context={}){
    if(!runSettings.videoProvider || !runSettings.videoModel){
        throw new Error(tr('smart.errNoVideoModel'));
    }
    if(
        typeof smartCatalogHasSelection === 'function'
        && !smartCatalogHasSelection(
            'video',
            runSettings.videoProvider,
            runSettings.videoModel
        )
    ){
        throw new Error(tr('smart.modelUnavailable'));
    }
    if(runSettings.videoProvider === 'jimeng' && typeof smartCatalogEntry === 'function'){
        const entry = smartCatalogEntry('video', runSettings.videoProvider, runSettings.videoModel);
        if(entry) runSettings = {...runSettings, videoModel:entry.model};
    }
    try {
        const uploadedRefs = applyUploadedUrlsToSmartRefs(refs, runSettings);
        const manualLinks = manualSmartMediaLinks(runSettings).map(item => ({...item,kind:item.kind || 'video'}));
        const videoCapabilities = window.SmartCanvasModules.videoCapabilities;
        const videoCapabilityContext = typeof smartVideoCapabilityProviderContext === 'function'
            ? smartVideoCapabilityProviderContext(runSettings)
            : {};
        const videoCapability = await videoCapabilities?.load(
            runSettings.videoProvider,
            runSettings.videoModel,
            videoCapabilityContext
        );
        const supportedModelIds = videoCapability?.supported_model_ids;
        const canonicalModel = runSettings.videoProvider === 'jimeng'
            ? videoCapabilities?.canonicalModel?.('jimeng', runSettings.videoModel,
                supportedModelIds?.length ? supportedModelIds : null)
            : '';
        if(canonicalModel) runSettings = {...runSettings, videoModel:canonicalModel};
        const optionSettings = videoCapabilities?.applyComposerOptions(runSettings, videoCapability) || runSettings;
        const jimengCapability = runSettings.videoProvider === 'jimeng' ? videoCapability : null;
        const resolvedState = videoCapabilities.resolve(
            optionSettings,
            [...uploadedRefs,...manualLinks],
            videoCapability
        );
        const jimengResolved = jimengCapability
            ? videoCapabilities.reconcile(optionSettings, [...uploadedRefs,...manualLinks], jimengCapability)
            : null;
        const effectiveSettings = jimengResolved?.settings || optionSettings;
        const referenceState = jimengResolved?.state || resolvedState;
        const referenceValidation = videoCapabilities.validateReferences(referenceState);
        if(!referenceValidation.valid){
            if(referenceValidation.reason === 'reference-mode-unsupported'){
                throw new Error(tr('smart.videoReferenceModeUnsupported'));
            }
            throw new Error(trf('smart.videoReferenceInvalid', {
                reason:referenceValidation.reason || '',
                count:referenceValidation.count ?? referenceState.counts.total,
                minimum:referenceValidation.minimum ?? '—',
                maximum:referenceValidation.maximum ?? '—'
            }));
        }
        const modelCapabilityModule = window.SmartCanvasModules.modelCapabilities;
        const modelCapability = videoCapability?.model_capability;
        const capabilityParameters = {
            duration_seconds:Number(effectiveSettings.videoDuration) || 5
        };
        if(effectiveSettings.videoAspect && effectiveSettings.videoAspect !== 'adaptive') capabilityParameters.aspect_ratio = effectiveSettings.videoAspect;
        if(effectiveSettings.videoResolution) capabilityParameters.resolution = effectiveSettings.videoResolution;
        if(effectiveSettings.videoEnhancePrompt) capabilityParameters.enhance_prompt = true;
        if(effectiveSettings.videoEnableUpsample) capabilityParameters.enable_upsample = true;
        if(effectiveSettings.videoWatermark) capabilityParameters.watermark = true;
        if(effectiveSettings.videoCameraFixed) capabilityParameters.camera_fixed = true;
        if(effectiveSettings.videoGenerateAudio) capabilityParameters.generate_audio = true;
        const catalogValidation = modelCapabilityModule?.validate?.(modelCapability, {
            inputs:{
                text:1,
                image:Number(referenceState.counts?.image || 0),
                video:Number(referenceState.counts?.video || 0),
                audio:Number(referenceState.counts?.audio || 0)
            },
            inputRoles:{
                image:imageRefsOnly([...uploadedRefs,...manualLinks], null).map((ref, index) => {
                    // Match the submitted images: authoring labels and stale frame
                    // roles are not video input roles in all-around reference mode.
                    if(!effectiveSettings.videoUseFrameRoles) return '';
                    if(index === 0) return 'first_frame';
                    if(index === 1) return 'last_frame';
                    return '';
                })
            },
            parameters:capabilityParameters,
            catalogRevision:modelCapability?.catalog_revision || ''
        });
        if(catalogValidation && !catalogValidation.valid){
            throw new Error(modelCapabilityModule.validationMessage(catalogValidation, tr('smart.errRunFailed')));
        }
        const trustedSource = runSettings.videoTrustedAsset
            ? (['library','cloud','manual'].includes(runSettings.videoTrustedSource) ? runSettings.videoTrustedSource : 'library')
            : 'none';
        const useAssetUris = trustedSource === 'library';
        const targetPlatform = videoProviderPlatform(runSettings.videoProvider);
        let mismatchedAsset = false;
        const effectiveUrl = ref => {
            const uris = ref?.asset_uris && typeof ref.asset_uris === 'object' ? ref.asset_uris : null;
            if(useAssetUris && uris && Object.keys(uris).length){
                if(targetPlatform && uris[targetPlatform]) return uris[targetPlatform];
                mismatchedAsset = true;
            }
            return ref?.url;
        };
        const images = imageRefsOnly(uploadedRefs, null).map((ref, index) => {
            const item = {
                url:effectiveUrl(ref),
                name:ref.name || trf('canvas.imageNumber', {number: index + 1}),
                instance_id:ref.inputInstanceId || ref.outputId || inputRefKey(ref)
            };
            if(effectiveSettings.videoUseFrameRoles){
                if(index === 0) item.role = 'first_frame';
                else if(index === 1) item.role = 'last_frame';
            }
            return item;
        });
        const manualVideo = manualSmartVideoLink(runSettings)?.url || '';
        const videos = manualVideo
            ? manualSmartMediaLinks(runSettings).map(item => item.url).filter(Boolean)
            : videoRefsOnly(uploadedRefs).map(effectiveUrl).filter(Boolean);
        const audios = audioRefsOnly(uploadedRefs).map(effectiveUrl).filter(Boolean);
        if(mismatchedAsset) toast(tr('smart.assetPlatformMismatch'));
        const result = await generationProviderPostVideoTask({
            prompt,
            provider_id:runSettings.videoProvider,
            model:runSettings.videoModel,
            duration:Number(effectiveSettings.videoDuration) || 5,
            aspect_ratio:effectiveSettings.videoAspect || '16:9',
            resolution:effectiveSettings.videoResolution || '',
            images,
            videos,
            audios,
            enhance_prompt:Boolean(effectiveSettings.videoEnhancePrompt),
            enable_upsample:Boolean(effectiveSettings.videoEnableUpsample),
            watermark:Boolean(effectiveSettings.videoWatermark),
            camerafixed:Boolean(effectiveSettings.videoCameraFixed),
            generate_audio:Boolean(effectiveSettings.videoGenerateAudio),
            multimodal:jimengResolved
                ? jimengResolved.state.command === 'multimodal2video'
                : Boolean(runSettings.videoMultimodal),
            trusted_asset:useAssetUris,
            catalog_revision:modelCapability?.catalog_revision || videoCapability?.catalog_revision || '',
            ...generationProviderRunIdentity(context)
        }, context);
        if(result?.task_id){
            return generationProviderPending([{
                taskId:result.task_id,
                status:String(result.status || ''),
                actorId:result.actor_id || '',
                kind:'video',
                providerId:runSettings.videoProvider,
                model:runSettings.videoModel,
                nodeId:String(context.nodeId || ''),
                generationRequestIndex:0
            }], 'video');
        }
        if(result?.jimeng_pending) return generationProviderQueued({
            submitId:result.submit_id,
            kind:result.kind || 'video',
            actorId:result.actor_id || '',
            queueInfo:result.queue_info,
            message:result.message
        }, 'video');
        return generationProviderCompleted(result, 'video');
    } finally {
        transientSmartCloudLinks = [];
    }
}
async function submitGenerationProvider({prompt='', refs=[], settings:runSettings={}, context={}, onAccepted=null}={}){
    context = {...context, onAccepted};
    if(isApiLikeEngine(runSettings.engine) && runSettings.apiKind === 'video'){
        return generationProviderSubmitVideo(prompt, refs, runSettings, context);
    }
    if(isApiLikeEngine(runSettings.engine)) return generationProviderSubmitApiImage(prompt, refs, runSettings, context);
    throw new Error(`Unsupported generation provider: ${runSettings.engine || 'unknown'}`);
}

window.SmartCanvasModules = window.SmartCanvasModules || {};
window.SmartCanvasModules.generationProvider = Object.freeze({
    prepareApiImage:generationProviderPrepareApiImage,
    submit(options={}){
        return submitGenerationProvider(options);
    },
    workflowErrorMessage: generationProviderWorkflowErrorMessage
});
