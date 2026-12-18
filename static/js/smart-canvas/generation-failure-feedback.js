/*
 * Smart Canvas Generation Failure Feedback
 *
 * Stable error classification, safe diagnostic-report formatting, and
 * Generation Run aggregation. Localized copy is resolved by callers.
 */
(function(){
    const RULES = Object.freeze([
        {category:'reference_role_invalid', retryability:'modify_then_retry', statuses:[], signals:['的角色或顺序不符合当前模型要求','roles or order are not supported by this model']},
        {category:'canvas_sync_incomplete', retryability:'retry_later', statuses:[], signals:['canvas_sync_incomplete','实时同步尚未完成，生成任务未提交','live sync is not complete, so the generation task was not submitted','画布仍在同步，请稍后重试保存提示词','the canvas is still syncing. try saving the prompt again in a moment.']},
        {category:'reference_upload_rejected', retryability:'modify_then_retry', statuses:[], signals:['reference_upload_rejected','apimart 上传失败(413)']},
        {category:'reference_upload_failed', retryability:'retry_later', statuses:[], signals:['reference_upload_failed']},
        {category:'provider_account_restricted', retryability:'retry_later', statuses:[], signals:['provider account is temporarily restricted','account temporarily restricted']},
        {category:'agy_accounts_disabled', retryability:'modify_then_retry', statuses:[], signals:['antigravity cli 账号已全部停用']},
        {category:'provider_permission_denied', retryability:'modify_then_retry', statuses:[], signals:['dreamina_cli_permission_denied','current account is not allowed to use dreamina_cli','当前账号没有 dreamina_cli 使用权限']},
        {category:'credential_missing', retryability:'modify_then_retry', statuses:[], signals:['api key is not configured','api key not configured','missing api key','未配置 api key']},
        {category:'credential_invalid', retryability:'modify_then_retry', statuses:[401], signals:['invalid api key','incorrect api key','unauthorized api key','authentication failed']},
        {category:'model_unavailable', retryability:'modify_then_retry', statuses:[], signals:['model_not_found','model_unavailable','model not found','model is not available','模型不存在','模型不可用']},
        {category:'quota_insufficient', retryability:'modify_then_retry', statuses:[], signals:['insufficient quota','quota exceeded','insufficient balance','balance insufficient','credits insufficient','余额不足','额度不足','额度已用尽']},
        {category:'monthly_spending_cap', retryability:'modify_then_retry', statuses:[], signals:['your project has exceeded its monthly spending cap','monthly_spending_cap','月度支出上限']},
        {category:'rate_limited', retryability:'retry_later', statuses:[429], signals:['rate-limiting requests','rate limit','too many requests']},
        {category:'provider_busy', retryability:'retry_later', statuses:[503], signals:['service busy','provider busy','all channels failed','no available channel']},
        {category:'local_cli_timeout', retryability:'unknown', statuses:[], signals:['antigravity cli 本地等待超时','antigravity cli 执行超时']},
        {category:'layer_source_invalid', retryability:'modify_then_retry', statuses:[], signals:['layer_source_invalid']},
        {category:'reference_image_unavailable', retryability:'modify_then_retry', statuses:[], signals:['reference_image_unavailable']},
        {category:'repair_download_blocked', retryability:'unknown', statuses:[], signals:['repair_download_blocked']},
        {category:'repair_download_failed', retryability:'unknown', statuses:[], signals:['repair_download_failed']},
        {category:'repair_result_dimensions', retryability:'unknown', statuses:[], signals:['repair_result_dimensions']},
        {category:'repair_result_invalid', retryability:'unknown', statuses:[], signals:['repair_result_invalid']},
        {category:'layer_submission_unknown', retryability:'unknown', statuses:[], signals:['layer_submission_unknown']},
        {category:'layer_task_failed', retryability:'unknown', statuses:[], signals:['layer_task_failed']},
        {category:'layer_download_blocked', retryability:'unknown', statuses:[], signals:['layer_download_blocked']},
        {category:'layer_download_failed', retryability:'unknown', statuses:[], signals:['layer_download_failed','（download_failed）：image_download_failed']},
        {category:'layer_format_invalid', retryability:'unknown', statuses:[], signals:['layer_mime','layer_format_invalid']},
        {category:'layer_output_invalid', retryability:'unknown', statuses:[], signals:['layer_output_invalid','base_transparency','background layer must be opaque','图层拆分底图校验失败','图层校验失败','alpha_transparency_required','layer_dimensions','个图层下载或校验失败']},
        {category:'processing_timeout', retryability:'retry_later', statuses:[], signals:['maximum processing time','exceeded 15 minutes','processing timeout','task timed out']},
        {category:'network_timeout', retryability:'retry_later', statuses:[408,504], signals:['provider_network_timeout','connecttimeout','readtimeout','writetimeout','pooltimeout','gateway timeout','context deadline exceeded','network timeout','read timeout','connect timeout']},
        {category:'connection_interrupted', retryability:'retry_later', statuses:[], signals:['provider_connection_interrupted','disconnected','connection reset','connection aborted','tls error','broken pipe']},
        {category:'prompt_too_long', retryability:'modify_then_retry', statuses:[], signals:['prompt too long','prompt length exceeds','maximum prompt length','提示词过长','提示词长度','超过稳定上限']},
        {category:'repair_mask_too_large', retryability:'modify_then_retry', statuses:[], signals:['exceeds the maximum 2k size for masked editing']},
        {category:'unsupported_size', retryability:'modify_then_retry', statuses:[], signals:['aspect ratio','resolution invalid','invalid resolution','size invalid','unsupported size','image size must be auto','invalid value \'1k\' for \'--size','所选画幅或分辨率已不可用','画幅或分辨率已不可用','分辨率已不可用','画幅已不可用']},
        {category:'safety_blocked', retryability:'modify_then_retry', statuses:[], signals:['moderation','safety violation','content policy','content filtered']},
        {category:'empty_output', retryability:'retry_later', statuses:[], signals:['no image data','no images returned','empty output','没有返回图片数据']},
        {category:'local_dependency_missing', retryability:'modify_then_retry', statuses:[], signals:['未找到 gpt image 2 helper','gpt-image-2-skill','cli image generation is disabled','cli 生图已禁用']},
        {category:'application_internal_error', retryability:'unknown', statuses:[], signals:['application_internal_error','unexpected keyword','invalid adapter output','generation provider returned an invalid result']},
        {category:'provider_internal_error', retryability:'retry_later', statuses:[500,502], signals:['upstream internal error','provider internal error','internal server error']},
        {category:'cancelled_or_replaced', retryability:'not_needed', statuses:[409], signals:['cancelled','canceled','run was replaced','任务被新运行替换','目标节点已删除']},
        {category:'invalid_parameter', retryability:'modify_then_retry', statuses:[400,422], signals:['invalid parameter','unsupported parameter','bad request']},
    ]);
    const SECRET_PATTERN = /(?:api[\s_-]?key|token|authorization|cookie|password|secret|credential|signature)/i;

    function safeText(value){
        return String(value || '')
            .replace(/(?:file:\/\/|(?<![\w/])[a-z]:[\\/]|\\\\|\/(?:Users|home|root|private|var|tmp|Volumes|mnt|opt)\/|(?:~|\$HOME|%USERPROFILE%)[\\/])[^\r\n'"<>`]+/gi, '[PATH OMITTED]')
            .replace(/\b(?:https?|blob):\/\/[^\s'"<>`]+/gi, '[URL OMITTED]')
            .replace(/\bblob:[^\s'"<>`]+/gi, '[URL OMITTED]')
            .replace(/([?#])([^\s'"<>`]+)/g, (source, prefix, params) => /(?:=|%3d)/i.test(params)
                ? prefix + '[REDACTED]' : source)
            .replace(
                /((?<![\w-])(?:proxy[\s_-]?authorization|authorization|(?:set[\s_-]?)?cookie)[ \t]*[:=][ \t]*)[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/gi,
                '$1[REDACTED]',
            )
            .replace(
                /(["'](?:proxy[\s_-]?authorization|authorization|(?:set[\s_-]?)?cookie)["'][ \t]*:[ \t]*)(?:\[REDACTED\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]*)/gi,
                '$1[REDACTED]',
            )
            .replace(/(bearer[ \t]+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[a-z0-9._~+/%=-]+)/gi, '$1[REDACTED]')
            .replace(
                /((?<!\w)(?:x[\s_-]?)?(?:api[\s_-]?key|(?:access|refresh|auth|session)[\s_-]?token|secret[\s_-]?key|token|password|secret|credential|signature)["']?(?:\s+(?:provided|supplied|used|received|value|is))?[ \t]*[:=][ \t]*)(?:\[REDACTED\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;'"()<>]+)/gi,
                '$1[REDACTED]',
            )
            .replace(/(?<![a-z0-9_-])sk-(?:proj-|ant-|svcacct-|live-|test-)?[a-z0-9_-]{8,}/gi, '[REDACTED]')
            .replace(/(?<![a-z0-9_-])AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
            .replace(/(?<![a-z0-9_-])reroll_agent_[a-z0-9_-]{12,}/gi, '[REDACTED]')
            .replace(/(?<![a-z0-9_-])(?:gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})/g, '[REDACTED]')
            .replace(/data:[^\s,;]+;base64,[a-z0-9+/=]+/gi, '[BASE64 OMITTED]')
            .slice(0, 16000);
    }
    function safeScalar(value){
        if(value == null || typeof value === 'boolean' || typeof value === 'number') return value;
        return typeof value === 'string' ? safeText(value) : undefined;
    }
    function safeObject(value, depth=0){
        if(depth > 5) return undefined;
        const scalar = safeScalar(value);
        if(scalar !== undefined) return scalar;
        if(Array.isArray(value)) return value.slice(0, 100).map(item => safeObject(item, depth + 1)).filter(item => item !== undefined);
        if(!value || typeof value !== 'object') return undefined;
        return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
            if(SECRET_PATTERN.test(key) || /(?:url|base64|raw|response|headers?)/i.test(key) || safeText(key) !== key) return [];
            const safe = safeObject(item, depth + 1);
            return safe === undefined ? [] : [[key, safe]];
        }));
    }
    function billingEvidence(input){
        const source = input && typeof input === 'object' ? input : {};
        const allowed = ['cost','fee','charged','charge','credits','currency','refund','refunded','auto_refunded','billing_status'];
        const evidence = {};
        const visit = (value, depth=0) => {
            if(depth > 4 || !value) return;
            if(Array.isArray(value)){
                value.slice(0, 32).forEach(item => visit(item, depth + 1));
                return;
            }
            if(typeof value !== 'object') return;
            Object.entries(value).forEach(([key, item]) => {
                const normalized = key.toLowerCase();
                if(allowed.includes(normalized)){
                    const safe = safeScalar(item);
                    if(safe !== undefined && safe !== '') evidence[normalized] = safe;
                } else if(item && typeof item === 'object') visit(item, depth + 1);
            });
        };
        visit(source);
        return evidence;
    }
    function classify(input={}){
        const technicalError = safeText(input.technicalError || input.technical_error || input.error || input.message || '');
        // Persisted single-run logs may have only the provider's error string.
        const gemini = /^Gemini HTTP ([45]\d\d)(?: ([A-Z_]{2,40}))?\b/.exec(technicalError);
        const legacy = /^(?:Client|Server) error ['"]([45]\d\d)\b/.exec(technicalError);
        const imageHttp = /图片接口错误[（(]HTTP\s+([45]\d\d)[）)]/i.exec(technicalError);
        const duplicateImage = /Duplicate parameter:\s*['"]image['"]/i.test(technicalError);
        const duplicateParameter = duplicateImage || /"code"\s*:\s*"duplicate_parameter"/i.test(technicalError);
        const httpStatus = Number(input.httpStatus || input.http_status || input.statusCode || input.status_code
            || input.diagnostics?.status_code || input.diagnostics?.http_status || gemini?.[1] || legacy?.[1] || imageHttp?.[1] || 0);
        const errorCode = safeText(input.errorCode || input.error_code || input.upstream_error_code
            || input.diagnostics?.upstream_error_code || gemini?.[2] || (duplicateParameter ? 'duplicate_parameter' : ''));
        const haystack = `${technicalError}\n${errorCode}`.toLowerCase();
        // Older edit adapters wrapped this rejection in a generic HTTP 502.
        const rule = RULES.find(candidate => {
            if(errorCode === 'duplicate_parameter') return candidate.category === 'invalid_parameter';
            return (candidate.statuses.includes(httpStatus)
                && !(candidate.category === 'provider_internal_error'
                    && (!technicalError || /^(生成失败|generation failed)$/i.test(technicalError.trim()))
                    && !errorCode))
                || candidate.signals.some(signal => haystack.includes(signal));
        });
        const category = rule?.category || 'unknown';
        const providerId = safeText(input.providerId || input.provider_id || '');
        let providerKey = '';
        if(category === 'provider_account_restricted' && providerId.toLowerCase() === 'apimart') providerKey = '.apimart';
        if(category === 'quota_insufficient' && technicalError.startsWith('Antigravity CLI ')) providerKey = '.agy';
        if(category === 'network_timeout' && /\bWriteTimeout\b/i.test(technicalError)) providerKey = '.upload';
        if(errorCode === 'duplicate_parameter' && (duplicateImage || /"param"\s*:\s*"image"/.test(technicalError))){
            providerKey = '.duplicateImage';
        }
        return {
            category,
            matchSignals:[httpStatus ? `http:${httpStatus}` : '', errorCode ? `code:${errorCode}` : ''].filter(Boolean),
            titleKey:`smart.error.${category}${providerKey}.title`,
            descriptionKey:`smart.error.${category}${providerKey}.description`,
            actionKey:`smart.error.${category}${providerKey}.action`,
            retryability:rule?.retryability || 'unknown',
            billingEvidence:{
                ...billingEvidence(input.billingEvidence || input.billing_evidence || {}),
                ...billingEvidence(input)
            },
            technicalError,
            httpStatus,
            errorCode,
            providerId,
        };
    }
    function isMediaFailure(category){
        return category === 'reference_image_unavailable' || category.startsWith('layer_')
            || category.startsWith('repair_download_') || category.startsWith('repair_result_');
    }
    function localize(error, translate){
        const tr = typeof translate === 'function' ? translate : key => key;
        // Revisit generic errors when the stored provider response is more specific.
        const classified = classify(error);
        const correctedClassification = classified.errorCode === 'duplicate_parameter'
            || classified.titleKey.endsWith('.agy.title')
            || isMediaFailure(classified.category)
            || ['monthly_spending_cap','network_timeout','local_cli_timeout','agy_accounts_disabled'].includes(classified.category)
            || (error?.category === 'provider_internal_error'
                && ['network_timeout','connection_interrupted','application_internal_error','unknown'].includes(classified.category));
        const value = error?.category && error.category !== 'unknown' && !correctedClassification
            ? error
            : classified;
        return {
            ...value,
            title:tr(value.titleKey),
            description:tr(value.descriptionKey),
            action:tr(value.actionKey),
        };
    }
    const recoveryActions = Object.freeze({
        model_unavailable:'models',
        credential_missing:'credentials',
        credential_invalid:'credentials',
        provider_permission_denied:'credentials',
        canvas_sync_incomplete:'reconnect',
        prompt_too_long:'prompt',
        unsupported_size:'output',
        reference_role_invalid:'references',
    });
    function recoveryAction(error){
        return recoveryActions[classify(error || {}).category] || recoveryActions[error?.category] || '';
    }
    function actionName(input={}, translate){
        const tr = typeof translate === 'function' ? translate : key => key;
        if(typeof input === 'string') input = {kind:input};
        const explicit = safeText(input?.actionName || input?.action_name || '').trim();
        if(explicit) return explicit;
        const kind = String(
            input?.actionKind || input?.action_kind || input?.kind
            || input?.outputKind || input?.output_kind || ''
        ).toLowerCase();
        if(kind === 'video') return tr('smart.action.generateVideo');
        if(['text','prompt','chat'].includes(kind)) return tr('smart.action.generateText');
        if(['matting','cutout','background-removal'].includes(kind)) return tr('smart.action.matting');
        if(kind === 'image') return tr('smart.action.generateImage');
        return tr('smart.action.generate');
    }
    function aggregate(tasks=[], translate, format, options={}){
        const tr = typeof translate === 'function' ? translate : key => key;
        const trf = typeof format === 'function' ? format : (key, values) => `${tr(key)} ${JSON.stringify(values)}`;
        const operation = safeText(options.actionName || options.action_name || actionName(options, tr));
        const normalized = (tasks || []).map((task, index) => {
            const status = String(task?.status || (task?.error ? 'failed' : 'succeeded'));
            return {
                ...task,
                index:Number(task?.index ?? index),
                status,
                error:status === 'failed' ? classify(task?.errorDetail || task) : null,
            };
        });
        const successful = normalized.filter(task => task.status === 'succeeded');
        const failed = normalized.filter(task => task.status === 'failed');
        const groups = new Map();
        const technicalDetails = new Map();
        failed.forEach(task => {
            const category = task.error.category;
            const group = groups.get(category) || {count:0, error:task.error};
            group.count += 1;
            groups.set(category, group);
            const useDescription = task.error.technicalError.startsWith('Gemini HTTP ')
                || task.error.titleKey?.endsWith('.agy.title')
                || task.error.errorCode === 'duplicate_parameter'
                || isMediaFailure(category)
                || ['rate_limited','monthly_spending_cap','network_timeout','local_cli_timeout','agy_accounts_disabled'].includes(category);
            const detail = useDescription && category !== 'unknown'
                ? tr(task.error.descriptionKey)
                : task.error.technicalError.trim() || tr(task.error.titleKey);
            const detailGroup = technicalDetails.get(detail) || {count:0, label:detail};
            detailGroup.count += 1;
            technicalDetails.set(detail, detailGroup);
        });
        const reasons = [...groups.entries()].map(([category, group]) => ({
            category,
            count:group.count,
            label:tr(group.error.titleKey),
        }));
        const status = failed.length
            ? (successful.length ? 'partial' : 'failed')
            : 'success';
        const detailText = [...technicalDetails.values()].map(item => item.count > 1
            ? trf('smart.failureReasonCount', item)
            : item.label
        ).join(tr('smart.listSeparator'));
        let title = '';
        let message = '';
        if(!failed.length){
            title = trf('smart.generationSuccessSummary', {count:successful.length});
        } else if(successful.length){
            title = trf('smart.generationPartialTitle', {
                action_name:operation,
                success:successful.length,
                failed:failed.length,
            });
            message = trf('smart.generationFailureReasons', {reasons:detailText});
        } else {
            title = trf('smart.generationActionFailedTitle', {action_name:operation});
            message = trf('smart.generationFailureReasons', {reasons:detailText});
        }
        const summary = [title, message].filter(Boolean).join(tr('smart.sentenceSeparator'));
        return {tasks:normalized, successfulCount:successful.length, failedCount:failed.length, totalCount:normalized.length, reasons, status, title, message, summary};
    }
    function referenceSummary(refs=[]){
        return (refs || []).slice(0, 32).map(ref => {
            const sourceUrl = String(ref?.url || ref?.src || '');
            const urlName = sourceUrl.startsWith('data:')
                ? ''
                : sourceUrl.split(/[?#]/)[0].split('/').pop() || '';
            const rawName = String(ref?.name || ref?.filename || urlName);
            const name = rawName.split(/[\\/]/).pop() || '';
            return {
                name:safeText(name),
                kind:safeText(ref?.kind || ref?.type || ''),
                width:Number(ref?.width || 0),
                height:Number(ref?.height || 0),
            };
        });
    }
    function logValueScore(value){
        if(Array.isArray(value)) return value.reduce((score, item) => score + logValueScore(item), value.length * 4);
        if(value && typeof value === 'object') return Object.values(value).reduce((score, item) => score + logValueScore(item), 2);
        if(typeof value === 'string') return value.trim() ? Math.min(20, value.trim().length) : 0;
        return value == null || value === false || value === 0 ? 0 : 1;
    }
    function logErrorScore(value){
        const text = String(value || '').trim();
        if(!text) return 0;
        const category = classify({technicalError:text}).category;
        return (category === 'empty_output' ? 1 : 100) + Math.min(50, text.length);
    }
    function mergeLogRecords(left={}, right={}){
        const leftScore = logValueScore(left);
        const rightScore = logValueScore(right);
        const preferred = rightScore >= leftScore ? right : left;
        const fallback = preferred === right ? left : right;
        const merged = {...fallback, ...preferred};
        for(const key of ['generationRunId','runId','nodeId','nodeType','platform','model','prompt','requestHash']){
            if(!merged[key]) merged[key] = fallback[key] || '';
        }
        for(const key of ['refs','tasks','outputs']){
            const first = Array.isArray(left[key]) ? left[key] : [];
            const second = Array.isArray(right[key]) ? right[key] : [];
            merged[key] = logValueScore(second) >= logValueScore(first) ? second : first;
        }
        merged.request = {
            ...(left.request && typeof left.request === 'object' ? left.request : {}),
            ...(right.request && typeof right.request === 'object' ? right.request : {}),
        };
        merged.diagnostics = {
            ...(left.diagnostics && typeof left.diagnostics === 'object' ? left.diagnostics : {}),
            ...(right.diagnostics && typeof right.diagnostics === 'object' ? right.diagnostics : {}),
        };
        const leftError = left.error || left.errorSummary || '';
        const rightError = right.error || right.errorSummary || '';
        merged.error = logErrorScore(rightError) >= logErrorScore(leftError) ? rightError : leftError;
        const leftDetail = left.errorDetail || left.error_detail || null;
        const rightDetail = right.errorDetail || right.error_detail || null;
        merged.errorDetail = logValueScore(rightDetail) >= logValueScore(leftDetail) ? rightDetail : leftDetail;
        return merged;
    }
    // A recovered run may have no client timer or settings snapshot.
    function withRunDetails(log){
        const tasks = Array.isArray(log.tasks) ? log.tasks : [];
        const elapsed = [log.runMs, log.durationMs, log.duration_ms].map(Number).find(ms => Number.isFinite(ms) && ms > 0);
        const runMs = Math.round(elapsed || Math.max(0, ...tasks.map(task => Number(task?.runMs)).filter(Number.isFinite)));
        const request = {...log.request};
        const params = log.diagnostics?.parameters || {};
        const values = {provider_id:params.provider_id || log.diagnostics?.provider_id, model:params.model, size:params.size || params.resolution_tier};
        for(const [key, value] of Object.entries(values)){
            if(!request[key] && typeof value === 'string') request[key] = value;
        }
        return {...log, request, runMs, durationMs:runMs};
    }
    function diagnosticReport(log={}, options={}){
        log = withRunDetails(log);
        const tr = typeof options.translate === 'function' ? options.translate : key => key;
        const trf = typeof options.format === 'function' ? options.format : (key, values) => `${tr(key)} ${JSON.stringify(values)}`;
        const aggregateValue = aggregate(log.tasks || [], tr, trf);
        // A single server run can finish without any child task records.
        const hasTasks = aggregateValue.tasks.length > 0;
        const successfulCount = hasTasks ? aggregateValue.successfulCount
            : Number(log.successfulCount || log.outputs?.length || (log.status === 'success' ? 1 : 0));
        const failedCount = hasTasks ? aggregateValue.failedCount : Number(log.failedCount || (log.status === 'failed' ? 1 : 0));
        const totalCount = hasTasks ? aggregateValue.totalCount : Math.max(Number(log.totalCount || 0), successfulCount + failedCount);
        const diagnostics = log.diagnostics || {};
        const primaryTask = aggregateValue.tasks.find(task => task.status === 'failed') || aggregateValue.tasks[0] || {};
        const rawError = primaryTask.error || log.errorDetail || log.error_detail || log.error;
        const storedError = typeof rawError === 'string' ? {technicalError:rawError} : rawError;
        const primaryError = storedError ? localize({
            ...storedError,
            technicalError:storedError.technicalError || storedError.technical_error || log.error,
            diagnostics,
        }, tr) : null;
        const upstreamTaskId = primaryTask.upstreamTaskId || primaryTask.upstream_task_id || log.upstreamTaskId || log.upstream_task_id || '-';
        const lines = [
            tr('smart.diagnosticReportTitle'),
            `${tr('smart.diagnosticVersion')}: ${safeText(options.version || log.version || '-')}`,
            `${tr('smart.diagnosticLanguage')}: ${safeText(options.language || log.language || '-')}`,
            `${tr('smart.diagnosticGeneratedAt')}: ${new Date(log.createdAt || Date.now()).toISOString()}`,
            `${tr('smart.diagnosticStatus')}: ${tr(`smart.runStatus.${log.status || aggregateValue.status || 'failed'}`)}`,
            `${tr('smart.diagnosticDuration')}: ${log.runMs} ms`,
            `${tr('smart.diagnosticTask')}: ${safeText(options.task || '-')}`,
            `${tr('smart.diagnosticNode')}: ${safeText(options.node || '-')}`,
            `${tr('smart.diagnosticRunId')}: ${safeText(log.generationRunId || log.runId || log.run_id || log.id || '-')}`,
            `${tr('smart.diagnosticUpstreamTaskId')}: ${safeText(upstreamTaskId)}`,
            `${tr('smart.diagnosticRequestFingerprint')}: ${safeText(log.requestHash || diagnostics.request_fingerprint || '-')}`,
            `${tr('smart.diagnosticRecoverable')}: ${Boolean(log.recoverable ?? diagnostics.recoverable)}`,
            `${tr('smart.platform')}: ${safeText(log.platform || '-')}`,
            `${tr('smart.model')}: ${safeText(log.model || log.request.model || '-')}`,
            `${tr('smart.diagnosticOutputSettings')}: ${safeText(options.outputSettings || log.request.size || '-')}`,
            `${tr('smart.diagnosticCategory')}: ${safeText(primaryError?.category || '-')}`,
            `${tr('smart.diagnosticUserMessage')}: ${primaryError ? safeText(`${primaryError.title} — ${primaryError.description} ${primaryError.action}`) : '-'}`,
            `${tr('smart.diagnosticHttpStatus')}: ${primaryError?.httpStatus || '-'}`,
            `${tr('smart.diagnosticErrorCode')}: ${safeText(primaryError?.errorCode || '-')}`,
            `${tr('smart.diagnosticTechnicalError')}: ${safeText(primaryError?.technicalError || log.error || '-')}`,
            `${tr('smart.diagnosticReferenceCount')}: ${Number((log.refs || []).length)}`,
            `${tr('smart.diagnosticParameters')}: ${JSON.stringify(safeObject(log.request || {}))}`,
            `${tr('smart.diagnosticCounts')}: ${successfulCount}/${failedCount}/${totalCount}`,
        ];
        if(hasTasks) lines.push('', tr('smart.diagnosticTasks'));
        aggregateValue.tasks.forEach((task, index) => {
            const error = task.error ? localize(task.error, tr) : null;
            lines.push(
                `#${index + 1}`,
                `${tr('smart.diagnosticLocalTaskId')}: ${safeText(task.localTaskId || task.taskId || '-')}`,
                `${tr('smart.diagnosticUpstreamTaskId')}: ${safeText(task.upstreamTaskId || task.upstream_task_id || '-')}`,
                `${tr('smart.diagnosticStatus')}: ${safeText(task.status || '-')}`,
                `${tr('smart.diagnosticDuration')}: ${Math.round(Number(task.runMs || 0))} ms`,
            );
            if(error){
                lines.push(
                    `${tr('smart.diagnosticCategory')}: ${error.category}`,
                    `${tr('smart.diagnosticUserMessage')}: ${error.title} — ${error.description} ${error.action}`,
                    `${tr('smart.diagnosticTechnicalError')}: ${safeText(error.technicalError)}`,
                    `${tr('smart.diagnosticErrorCode')}: ${safeText(error.errorCode || '-')}`,
                    `${tr('smart.diagnosticHttpStatus')}: ${error.httpStatus || '-'}`,
                    `${tr('smart.diagnosticBilling')}: ${Object.keys(error.billingEvidence).length ? JSON.stringify(error.billingEvidence) : tr('smart.billingUnknown')}`,
                );
            }
            lines.push('');
        });
        return safeText(lines.join('\n')).replace(/\[URL OMITTED\][^\n]*/g, '[URL OMITTED]');
    }

    window.SmartCanvasModules = window.SmartCanvasModules || {};
    window.SmartCanvasModules.generationFailureFeedback = Object.freeze({
        rules:RULES,
        classify,
        isMediaFailure,
        localize,
        recoveryAction,
        actionName,
        aggregate,
        diagnosticReport,
        safeText,
        safeObject,
        billingEvidence,
        referenceSummary,
        mergeLogRecords,
        withRunDetails,
    });
})();
