/* Unified Smart Canvas Model Capability Catalog */
const smartModelCapabilityCache = new Map();

function smartModelCapabilityContext(context={}){
    return {
        protocol:String(context?.protocol || '').trim().toLowerCase(),
        base_url:String(context?.base_url || context?.baseUrl || '').trim()
    };
}
function smartModelCapabilityKey(providerId='', modelId='', operation='', context={}){
    const route = smartModelCapabilityContext(context);
    return [providerId,modelId,operation,route.protocol,route.base_url]
        .map(value => String(value || '').trim())
        .join('\u001f');
}
function smartModelCapabilityFallback(providerId='', modelId='', operation=''){
    return {
        provider_id:String(providerId || '').trim(),
        model_id:String(modelId || '').trim(),
        operation:String(operation || '').trim(),
        capability_schema_version:1,
        catalog_revision:'',
        support_state:'unknown',
        source:'fallback',
        source_url:null,
        confirmed_at:null,
        fetched_at:null,
        expires_at:null,
        inputs:{},
        input_rules:{},
        output:{},
        parameters:{},
        media_contract:{}
    };
}
function smartModelCapabilityClean(value, providerId='', modelId='', operation=''){
    const fallback = smartModelCapabilityFallback(providerId, modelId, operation);
    if(!value || typeof value !== 'object') return fallback;
    const states = new Set(['supported','unknown']);
    const supportState = states.has(value.support_state) ? value.support_state : 'unknown';
    return {
        ...fallback,
        ...value,
        provider_id:String(value.provider_id || providerId || '').trim(),
        model_id:String(value.model_id || modelId || '').trim(),
        operation:String(value.operation || operation || '').trim(),
        capability_schema_version:Number(value.capability_schema_version) || 1,
        catalog_revision:String(value.catalog_revision || ''),
        support_state:supportState,
        inputs:value.inputs && typeof value.inputs === 'object' ? value.inputs : {},
        input_rules:value.input_rules && typeof value.input_rules === 'object' ? value.input_rules : {},
        output:value.output && typeof value.output === 'object' ? value.output : {},
        parameters:value.parameters && typeof value.parameters === 'object' ? value.parameters : {},
        media_contract:value.media_contract && typeof value.media_contract === 'object' ? value.media_contract : {}
    };
}
async function smartModelCapabilityLoad(providerId='', modelId='', operation='', context={}){
    const route = smartModelCapabilityContext(context);
    const key = smartModelCapabilityKey(providerId, modelId, operation, route);
    if(!context.refresh && smartModelCapabilityCache.has(key)) return smartModelCapabilityCache.get(key);
    const query = new URLSearchParams({
        provider_id:String(providerId || ''),
        model:String(modelId || ''),
        operation:String(operation || ''),
        protocol:route.protocol,
        base_url:route.base_url
    });
    const value = await fetch(`/api/model-capabilities?${query}`,{signal:context.signal}).then(async response => {
        if(!response.ok) throw new Error(await response.text());
        return response.json();
    }).catch(() => smartModelCapabilityFallback(providerId, modelId, operation));
    const capability = smartModelCapabilityClean(value, providerId, modelId, operation);
    smartModelCapabilityCache.set(key, capability);
    return capability;
}
function smartModelCapabilityCurrent(providerId='', modelId='', operation='', context={}){
    return smartModelCapabilityCache.get(smartModelCapabilityKey(providerId, modelId, operation, context))
        || smartModelCapabilityFallback(providerId, modelId, operation);
}
function smartModelCapabilityOutputCountMaximum(capability={}, fallback=4){
    const contract = capability?.model_capability || capability || {};
    const maximum = Number(contract?.output?.count?.maximum);
    return Number.isFinite(maximum) && maximum >= 1
        ? Math.floor(maximum)
        : Math.max(1, Math.floor(Number(fallback) || 1));
}
function smartImageParameterOptions(capability){
    const options = capability?.parameters || {};
    const names = capability?.media_contract?.generation_parameter_names;
    return ['thinking_level','background'].filter(key => names?.includes(key) && options[key]?.visible && options[key].values?.length);
}
function smartModelCapabilityValidate(capability={}, {inputs={},inputRoles={},parameters={},catalogRevision=''}={}){
    const errors = [];
    if(!catalogRevision || !capability.catalog_revision || catalogRevision !== capability.catalog_revision){
        return {valid:false,errors:[{
            code:'catalog_changed',
            field:'catalog_revision',
            expected:capability.catalog_revision || '',
            actual:catalogRevision || ''
        }]};
    }
    const normalizedCounts = {};
    const outputFormat = parameters.output_format || capability.parameters?.output_format?.default;
    if(outputFormat){
        const reject = (field, code='image_format_conflict') => errors.push({code,field,format:outputFormat});
        if(parameters.transparent_png && !['png','webp'].includes(outputFormat)) reject('transparent_png');
        if('output_compression' in parameters && !['jpeg','webp'].includes(outputFormat)) reject('output_compression');
        if(outputFormat !== 'gif') ['frame_size','frame_count','frame_duration_ms'].filter(key => key in parameters).forEach(key => reject(key));
        if(outputFormat !== 'svg' && 'svg_model' in parameters) reject('svg_model');
        if(outputFormat === 'svg'){
            if(inputs.image) reject('image');
            if((parameters.count ?? 1) !== 1) reject('count');
            if(!parameters.svg_model) reject('svg_model','svg_model_required');
        }
        if(outputFormat === 'gif'){
            if(inputs.image > 16) reject('image');
            if(![1,2,3,4].includes(parameters.count ?? 1)) reject('count');
            ['aspect_ratio','resolution_tier','custom_size'].filter(key => key in parameters).forEach(key => reject(key));
            const frames = parameters.frame_count ?? 9;
            const duration = parameters.frame_duration_ms ?? 200;
            if(Number.isInteger(duration) && duration % 10) reject('frame_duration_ms');
            const match = String(parameters.frame_size || '512x512').match(/^([0-9]{1,5})x([0-9]{1,5})$/);
            const width = Number(match?.[1]), height = Number(match?.[2]);
            const [columns,rows] = frames <= 8 ? [4,2] : frames === 9 ? [3,3] : frames <= 12 ? [4,3] : [4,4];
            const valid = Number.isInteger(frames) && frames >= 2 && frames <= 16 && width > 0 && height > 0 && width % 16 === 0 && height % 16 === 0
                && [[columns,rows],[rows,columns]].some(([across,down]) => {
                    const sheetWidth = width * across, sheetHeight = height * down;
                    return Math.max(sheetWidth,sheetHeight) <= 3840 && sheetWidth * sheetHeight <= 8294400 && Math.max(sheetWidth,sheetHeight) <= 3 * Math.min(sheetWidth,sheetHeight);
                });
            if(!valid) reject('frame_size','gif_sheet_invalid');
        }
    }
    Object.entries(inputs || {}).forEach(([kind,rawCount]) => {
        const count = Number(rawCount);
        if(!Number.isInteger(count) || count < 0){
            errors.push({code:'input_invalid',field:kind,actual:rawCount});
            return;
        }
        normalizedCounts[kind] = count;
        const contract = capability.inputs?.[kind];
        const resolvedContract = contract || {};
        if(Number.isFinite(Number(resolvedContract.minimum)) && count < Number(resolvedContract.minimum)){
            errors.push({code:'input_minimum',field:kind,minimum:Number(resolvedContract.minimum),actual:count});
        }
        if(resolvedContract.maximum !== null && resolvedContract.maximum !== undefined && Number.isFinite(Number(resolvedContract.maximum)) && count > Number(resolvedContract.maximum)){
            errors.push({code:'input_maximum',field:kind,maximum:Number(resolvedContract.maximum),actual:count});
        }
    });
    const inputRules = capability.input_rules && typeof capability.input_rules === 'object'
        ? capability.input_rules
        : {};
    (inputRules.totals || []).forEach(rule => {
        if(!rule || typeof rule !== 'object') return;
        const actual = (rule.inputs || []).reduce(
            (total, kind) => total + Number(normalizedCounts[String(kind || '')] || 0),
            0
        );
        if(rule.active_when_any_present && actual === 0) return;
        const field = String(rule.id || 'input_total');
        if(Number.isFinite(Number(rule.minimum)) && actual < Number(rule.minimum)){
            errors.push({code:'input_total_minimum',field,minimum:Number(rule.minimum),actual});
        }
        if(rule.maximum !== null && rule.maximum !== undefined && Number.isFinite(Number(rule.maximum)) && actual > Number(rule.maximum)){
            errors.push({code:'input_total_maximum',field,maximum:Number(rule.maximum),actual});
        }
    });
    (inputRules.requirements || []).forEach(rule => {
        if(!rule || typeof rule !== 'object') return;
        const condition = rule.when && typeof rule.when === 'object' ? rule.when : {};
        const conditionCount = Number(normalizedCounts[String(condition.input || '')] || 0);
        const conditionMinimum = Number(condition.minimum ?? 1);
        if(conditionCount < conditionMinimum) return;
        const actual = (rule.any_of || []).reduce(
            (total, kind) => total + Number(normalizedCounts[String(kind || '')] || 0),
            0
        );
        const minimum = Number(rule.minimum ?? 1);
        if(actual < minimum){
            errors.push({code:'input_combination',field:String(rule.id || 'input_combination'),minimum,actual});
        }
    });
    const rolesByInput = inputRoles && typeof inputRoles === 'object' ? inputRoles : {};
    (inputRules.role_groups || []).forEach(rule => {
        if(!rule || typeof rule !== 'object') return;
        const kind = String(rule.input || '');
        const rawRoles = Array.isArray(rolesByInput[kind]) ? rolesByInput[kind] : [];
        const actualRoles = rawRoles.map(role => String(role || '').trim());
        if(!actualRoles.some(Boolean)) return;
        const expectedRoles = (rule.roles || []).map(role => String(role || '').trim());
        const orderedRoles = actualRoles.filter(Boolean);
        const minimum = Number(rule.minimum ?? 0);
        const maximum = Number(rule.maximum ?? expectedRoles.length);
        const expectedPrefix = expectedRoles.slice(0, orderedRoles.length);
        if(
            orderedRoles.length < minimum
            || orderedRoles.length > maximum
            || orderedRoles.some((role, index) => role !== expectedPrefix[index])
        ){
            errors.push({code:'input_role',field:kind,allowed:expectedRoles,actual:orderedRoles});
        }
        const exclusiveInputs = (rule.exclusive_inputs || []).map(value => String(value || ''));
        const exclusiveCount = exclusiveInputs.reduce(
            (total, value) => total + Number(normalizedCounts[value] || 0),
            0
        );
        if(exclusiveCount){
            errors.push({code:'input_combination',field:String(rule.id || kind),actual:exclusiveCount});
        }
    });
    if(Object.hasOwn(parameters || {}, 'custom_size')){
        const limits = capability.parameters?.custom_size?.dimensions;
        const enabled = capability.parameters?.custom_resolution?.values?.includes(true);
        const match = typeof parameters.custom_size === 'string' && parameters.custom_size.match(/^([0-9]{1,5})x([0-9]{1,5})$/);
        const width = Number(match?.[1]), height = Number(match?.[2]);
        let code = '';
        if(!enabled || !limits) code = 'unsupported';
        else if(!match) code = 'integer';
        else code = globalThis.RerollImageDimensions.validate(width, height, limits);
        if(code) errors.push({code:`custom_size_${code}`,field:'custom_size',limits});
        if(Object.hasOwn(parameters, 'aspect_ratio') || Object.hasOwn(parameters, 'resolution_tier')) errors.push({code:'custom_size_exclusive',field:'custom_size'});
    }
    Object.entries(parameters || {}).forEach(([key,value]) => {
        const contract = capability.parameters?.[key];
        if(!contract){
            errors.push({code:'parameter_unknown',field:key,actual:value});
            return;
        }
        const expectedType = contract.type;
        const typeMatches = expectedType === 'boolean'
            ? typeof value === 'boolean'
            : expectedType === 'number'
                ? typeof value === 'number' && Number.isFinite(value)
                : expectedType === 'integer'
                    ? Number.isInteger(value)
                    : expectedType === 'string'
                        ? typeof value === 'string'
                        : expectedType === 'array'
                            ? Array.isArray(value)
                            : true;
        if(!typeMatches){
            errors.push({code:'parameter_type',field:key,expected:expectedType,actual:value});
            return;
        }
        if(Array.isArray(contract.values) && contract.values.length && !contract.values.includes(value)){
            errors.push({code:'parameter_value',field:key,allowed:contract.values,actual:value});
            return;
        }
        const measured = Array.isArray(value) || typeof value === 'string' ? value.length : Number(value);
        if(contract.minimum !== null && contract.minimum !== undefined && Number.isFinite(measured) && measured < Number(contract.minimum)){
            errors.push({code:'parameter_minimum',field:key,minimum:Number(contract.minimum),actual:measured});
        }
        if(contract.maximum !== null && contract.maximum !== undefined && Number.isFinite(measured) && measured > Number(contract.maximum)){
            errors.push({code:'parameter_maximum',field:key,maximum:Number(contract.maximum),actual:measured});
        }
    });
    return {valid:!errors.length,errors,catalog_revision:capability.catalog_revision || ''};
}
function smartModelCapabilityErrorMessage(error={}, fallback=''){
    const translate = typeof tr === 'function' ? tr : key => key;
    const format = typeof trf === 'function' ? trf : (key,values) => `${key} ${JSON.stringify(values || {})}`;
    if(String(error.code || '').startsWith('custom_size_')) return format(`smart.customSize.${error.code.slice(12)}`, error.limits || {});
    const field = translate(`smart.capabilityField.${String(error.field || 'unknown')}`);
    const values = {field,actual:error.actual ?? '—',minimum:error.minimum ?? '—',maximum:error.maximum ?? '—'};
    const keys = {
        image_format_conflict:'smart.imageFormatConflict',
        gif_sheet_invalid:'smart.gifSheetInvalid',
        svg_model_required:'smart.svgModelRequired',
        repair_invalid:'smart.repair.invalid',
        repair_aspect_mismatch:'smart.repair.aspectMismatch',
        repair_media_missing:'smart.repair.mediaMissing',
        repair_source_changed:'smart.repair.sourceChanged',
        repair_too_large:'smart.repair.tooLarge',
        repair_mask_dimensions:'smart.repair.maskDimensions',
        repair_result_dimensions:'smart.repair.resultDimensions',
        repair_mask_binary:'smart.repair.binaryMask',
        repair_mask_empty:'smart.repair.selectRegion',
        repair_base_opaque:'smart.repair.opaqueRequired',
        catalog_changed:'smart.capabilityCatalogChanged',
        input_invalid:'smart.capabilityInputInvalid',
        input_minimum:'smart.capabilityInputMinimum',
        input_maximum:'smart.capabilityInputMaximum',
        input_total_minimum:'smart.capabilityInputTotalMinimum',
        input_total_maximum:'smart.capabilityInputTotalMaximum',
        input_combination:'smart.capabilityInputCombination',
        input_role:'smart.capabilityInputRole',
        input_count:'smart.capabilityInputCount',
        parameter_unknown:'smart.capabilityParameterUnknown',
        parameter_type:'smart.capabilityParameterType',
        parameter_value:'smart.capabilityParameterValue',
        parameter_minimum:'smart.capabilityParameterMinimum',
        parameter_maximum:'smart.capabilityParameterMaximum'
    };
    const key = keys[error.code];
    return key ? format(key, values) : (fallback || translate('smart.capabilityInvalid'));
}
function smartModelCapabilityValidationMessage(validation={}, fallback=''){
    return smartModelCapabilityErrorMessage(validation?.errors?.[0] || validation || {}, fallback);
}

window.SmartCanvasModules = window.SmartCanvasModules || {};
window.SmartCanvasModules.modelCapabilities = Object.freeze({
    invalidate:() => smartModelCapabilityCache.clear(),
    clean:smartModelCapabilityClean,
    fallback:smartModelCapabilityFallback,
    current:smartModelCapabilityCurrent,
    outputCountMaximum:smartModelCapabilityOutputCountMaximum,
    imageParameterOptions:smartImageParameterOptions,
    load:smartModelCapabilityLoad,
    validate:smartModelCapabilityValidate,
    errorMessage:smartModelCapabilityErrorMessage,
    validationMessage:smartModelCapabilityValidationMessage
});
