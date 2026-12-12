// Exercise the production Canvas UI with a local catalog and intercepted uploads.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const {chromium} = require('playwright');
const sharp = require('sharp');

const root = path.resolve(__dirname, '..');
const origin = 'http://nano-banana.local';
const entries = [
    {id:'google-banana',provider_id:'gemini',model:'nano-banana-3',name:'Nano Banana 3',protocol:'gemini'},
    {id:'relay-banana',provider_id:'relay',model:'nano-banana-3',name:'Nano Banana 3',protocol:'openai'},
    {id:'apimart-seedream',provider_id:'apimart',model:'seedream-5-0-pro',name:'Seedream 5.0 Pro',protocol:'apimart'}
];
const enumParameter = (values, value) => ({type:'enum',visible:true,editable:true,default:value,values});
const countParameter = {type:'integer',minimum:1,maximum:4};

function capability(provider, operation){
    const banana = provider !== 'apimart';
    const layers = operation === 'image.layer_decomposition';
    const tiers = layers ? (banana ? ['1K','2K'] : ['auto','1K','1.5K','2K']) : ['1K','2K','4K','8K'];
    const ratios = ['1:1','4:3','16:9'];
    return {
        support_state:layers || banana ? 'supported' : 'unknown', catalog_revision:'test-contract', operation,
        parameters:{resolution_tier:enumParameter(tiers,layers?'2K':'1K'), count:countParameter,
            ...(!layers ? {aspect_ratio:enumParameter(ratios,'1:1'), thinking_level:enumParameter(['minimal','medium','high'],'medium'),
                background:enumParameter(['auto','transparent'],'auto')} : {})},
        inputs:{text:{minimum:layers&&!banana?0:1,maximum:1}, image:{maximum:layers?1:14}},
        output:{count:{maximum:4}},
        media_contract:{known:true,aspect_ratios:ratios,resolution_tiers:tiers, supports_binary_mask:banana,
            default_resolution_tier:'1K', supports_transparent_png:banana,
            generation_parameter_names:banana?['thinking_level','background']:[],layer_decomposition_mode:banana?'prompt':'regions'}
    };
}

test('Nano Banana 3 Canvas controls, layer prompt and binary PNG submission', async t => {
    const browser = await chromium.launch({headless:true, executablePath:process.env.SMART_CANVAS_BROWSER
        || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
    t.after(() => browser.close());
    const page = await browser.newPage({viewport:{width:1440,height:1000}});
    const errors = [];
    const uploadedMasks = [];
    page.on('pageerror', error => errors.push(error.message));
    const source = await sharp({create:{width:200,height:160,channels:3,background:'#506080'}}).png().toBuffer();
    await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if(url.origin !== origin) return route.abort();
        if(url.pathname === '/api/model-capabilities'){
            return route.fulfill({json:capability(url.searchParams.get('provider_id'),url.searchParams.get('operation'))});
        }
        if(url.pathname === '/api/ai/upload'){
            const data = route.request().postDataBuffer();
            const start = data.indexOf(Buffer.from([137,80,78,71,13,10,26,10]));
            const end = data.indexOf(Buffer.from('IEND'),start);
            assert.ok(start >= 0 && end > start, 'a real PNG is attached to the upload');
            uploadedMasks.push(data.subarray(start,end+8));
            return route.fulfill({json:{files:[{url:'/assets/input/mask.png'}]}});
        }
        if(url.pathname === '/assets/output/source.png') return route.fulfill({contentType:'image/png',body:source});
        if(url.pathname.startsWith('/api/') || url.pathname === '/favicon.ico') return route.fulfill({json:{}});
        const file = path.resolve(root, `.${url.pathname}`);
        if(file.startsWith(path.join(root,'static')+path.sep) && fs.existsSync(file)) return route.fulfill({path:file});
        return route.fulfill({status:404,body:'Not found'});
    });
    await page.goto(`${origin}/static/smart-canvas.html?componentReview=nodes`);
    await page.waitForFunction(() => document.documentElement.dataset.nodesStatus === 'ready');
    await page.evaluate(configured => {
        aiProcessorModelEntries = () => configured;
        smartCatalogHasSelection = (_kind,id,model) => configured.some(entry => entry.provider_id===id && entry.model===model);
        nodes = [{id:'source',type:'smart-image',x:240,y:150,w:300,h:240,images:[{
            url:'/assets/output/source.png',kind:'image',natural_w:200,natural_h:160
        }]}];
        canvas.nodes = nodes;
        canvas.connections = [];
        canvasPersistence.startTransientSession({document:canvas});
        render();
    },entries);

    for(const provider of ['gemini','relay']){
        const prepared = await page.evaluate(async id => {
            const {generationProvider} = window.SmartCanvasModules;
            const settings = {provider_id:id,model:'nano-banana-3',ratio:'square',resolution:'8k',thinking_level:'high',background:'transparent'};
            const source = {url:'/assets/output/source.png',kind:'image'};
            return Promise.all([
                generationProvider.prepareApiImage('Draw a flower',[],settings),
                generationProvider.prepareApiImage('Change the flower',[source],settings)
            ]);
        },provider);
        for(const payload of prepared){
            assert.equal(payload.provider_id,provider);
            assert.equal(payload.size,'8192x8192');
            assert.equal(payload.resolution_tier,'8K');
            assert.equal(payload.thinking_level,'high');
            assert.equal(payload.background,'transparent');
        }
        assert.equal(prepared[0].reference_images.length,0);
        assert.equal(prepared[1].reference_images.length,1);
    }

    await page.evaluate(() => openAiProcessorForSmartImage('layer-decomposition','source',0));
    const dialog = page.locator('ic-ai-processor-dialog[processor="layer-decomposition"]');
    const layerPrompt = dialog.locator('ic-textarea[name="layer-prompt"]');
    await layerPrompt.waitFor({state:'visible'});
    assert.deepEqual(await dialog.evaluate(element => element.models.map(model => model.id)),entries.map(entry=>entry.id));
    assert.ok(await dialog.evaluate(element => element.submissionReason()));
    assert.equal(await dialog.locator('[data-layer-mode]').count(),0);
    await layerPrompt.locator('textarea').fill('Extract the flower and its pot');
    assert.equal(await dialog.evaluate(element => element.submissionReason()),'');
    await dialog.evaluate(async element => {
        element.selectedModel='apimart-seedream';
        element.reconcileLayerResolution(true);
        element.renderBody();
        await element.updateComplete;
    });
    assert.equal(await dialog.locator('[data-layer-mode]').count(),1);
    await dialog.evaluate(element => element.hide('discard-layer-draft'));

    await page.evaluate(async () => {
        const modules=window.SmartCanvasModules;
        modules.generationRun={...modules.generationRun,processor:async options => {
            window.maskPayload=await modules.generationProvider.prepareApiImage(options.prompt,[options.input,...options.references],options.runSettings,{localRepair:options.localRepair});
        }};
        await modules.imageRepair.open({nodeId:'source'});
    });
    await page.waitForFunction(() => document.querySelectorAll('#imageRepairModel option').length===2);
    const canvas = page.locator('#imageRepairCanvas');
    const bounds = await canvas.boundingBox();
    const brushAt = (x,y) => page.mouse.move(bounds.x + x*bounds.width/200,bounds.y + y*bounds.height/160);
    await brushAt(45,65);
    await page.mouse.down();
    await brushAt(150,65);
    await page.mouse.up();
    await page.locator('#imageRepairPrompt').fill('Draw a brass handle');
    await page.locator('#imageRepairGenerate').click();
    await page.waitForFunction(() => Boolean(window.maskPayload));
    const payload = await page.evaluate(() => window.maskPayload);
    assert.equal(payload.reference_images[0].url,'/assets/output/source.png');
    assert.equal(payload.local_repair.version,3);
    assert.equal(payload.local_repair.mask.url,'/assets/input/mask.png');
    for(const field of ['size','resolution_tier','target_aspect_ratio','background','transparent_png']) assert.ok(!(field in payload));
    assert.equal(uploadedMasks.length,1);
    const mask = await sharp(uploadedMasks[0]).ensureAlpha().raw().toBuffer({resolveWithObject:true});
    assert.deepEqual([mask.info.width,mask.info.height],[200,160]);
    let white=0;
    for(let i=0;i<mask.data.length;i+=4){
        const [r,g,b,a]=mask.data.subarray(i,i+4);
        assert.ok((r===0||r===255) && r===g && r===b && a===255);
        if(r===255) white++;
    }
    assert.ok(white>1000 && white<8000);
    assert.equal(mask.data[(65*200+95)*4],255);
    assert.equal(mask.data[(20*200+95)*4],0);
    assert.deepEqual(errors,[]);
});
