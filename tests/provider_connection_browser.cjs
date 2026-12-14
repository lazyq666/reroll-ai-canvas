const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { chromium } = require('playwright');

let server, browser, url;

before(async () => {
  server = spawn(process.execPath, [path.join(__dirname, 'api_settings_browser_app.cjs')], {
    env: { ...process.env, API_SETTINGS_PREVIEW_PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [output] = await once(server.stdout, 'data');
  url = String(output).match(/http:\/\/127\.0\.0\.1:\d+\/api-settings/)[0];
  browser = await chromium.launch({ headless: true, executablePath: process.env.SMART_CANVAS_BROWSER });
});

after(async () => {
  await browser?.close();
  if (server?.exitCode === null) {
    server.kill();
    await once(server, 'exit');
  }
});

function catalog(protocol, account = '') {
  const [image, chat, video] = [`${protocol}-image-${account}`, `${protocol}-chat-${account}`, `${protocol}-video-${account}`];
  const label = `${protocol === 'gemini' ? 'Gemini' : 'OpenAI'} image ${account}`.trim();
  const textModels = Array.from({ length: 91 }, (_, index) => `text-${protocol}-${index}`);
  return {
    protocol, image_request_mode: 'openai',
    all: [image, chat, video, ...textModels],
    image_models: [image], chat_models: [chat, ...textModels], video_models: [video],
    model_names: { [image]: label },
  };
}

async function openSettings(t, { check, discover, width = 1440 } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  let providers = [];
  const saves = [];
  const checks = [];
  const discoveries = [];
  let visibility = {};
  const credentials = new Map();

  await page.route('**/api/providers', async route => {
    if (route.request().method() === 'PUT') {
      const next = route.request().postDataJSON();
      saves.push(next);
      providers = next.map(item => {
        const { api_key, clear_key, ...provider } = item;
        if (clear_key) credentials.delete(provider.id);
        else if (api_key) credentials.set(provider.id, api_key);
        return provider;
      });
    }
    await route.fulfill({ json: { providers: providers.map(provider => ({
      ...provider,
      has_key: credentials.has(provider.id),
      key_preview: credentials.has(provider.id) ? '••••same' : '',
      model_cache_token: credentials.has(provider.id) ? createHash('sha256').update(credentials.get(provider.id)).digest('hex') : '',
    })) } });
  });
  await page.route('**/api/admin/available-models', async route => {
    if (route.request().method() === 'PUT') visibility = route.request().postDataJSON().visible || visibility;
    const models = Object.fromEntries(Object.entries({ image: 'image_models', video: 'video_models', text: 'chat_models' })
      .map(([kind, field]) => [kind, providers.flatMap(provider => (provider[field] || []).map(model => {
        const id = `${provider.id}:${model}`;
        return { id, model, name: provider.model_names?.[model] || model, provider_id: provider.id,
          provider_name: provider.name, visible: visibility[kind]?.includes(id) ?? true };
      }))]));
    await route.fulfill({ json: { models } });
  });
  await page.route('**/api/providers/test-connection', async route => {
    const body = route.request().postDataJSON();
    checks.push(body);
    const data = await (check?.(body) ?? catalog(body.protocol));
    await route.fulfill({ json: { ok: true, model_count: data.all.length, ...data } });
  });
  await page.route('**/api/providers/fetch-models', async route => {
    const body = route.request().postDataJSON();
    discoveries.push(body);
    const data = await (discover?.(body) ?? catalog(body.protocol));
    await route.fulfill({ json: { total: data.all.length, ...data } });
  });
  await page.goto(url, { waitUntil: 'load' });
  await page.locator('#providerList ic-empty-state').waitFor();
  return { page, saves, checks, discoveries, credentials };
}

test('Both provider searches recognize aliases and fill the Base URL and protocol', async t => {
  const { page, saves, checks, credentials } = await openSettings(t, { width: 390 });
  await page.evaluate(() => window.StudioI18n.set('en'));
  await addPreset(page, '谷歌', 'Google Gemini');
  const base = page.locator('#baseInput input');
  assert.equal(await base.inputValue(), 'https://generativelanguage.googleapis.com/v1beta');
  await testKey(page, 'test-google-key');
  await page.locator('#connectionVerificationResult[tone="success"]').waitFor();

  for (const [alias, name, expectedUrl, protocol] of [
    ['ChatGPT', 'OpenAI', 'https://api.openai.com/v1', 'openai'],
    ['APIB', 'APIMart', 'https://api.apimart.ai/v1', 'apimart'],
    ['火山', 'Volcengine', 'https://ark.cn-beijing.volces.com/api/v3', 'volcengine'],
    ['深度求索', 'DeepSeek', 'https://api.deepseek.com', 'openai'],
    ['Open Router', 'OpenRouter', 'https://openrouter.ai/api/v1', 'openai'],
    ['硅基流动', 'SiliconFlow', 'https://api.siliconflow.cn/v1', 'openai'],
    ['通义千问', 'DashScope', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'openai'],
    ['智谱', 'Zhipu', 'https://open.bigmodel.cn/api/paas/v4', 'openai'],
    ['谷歌', 'Google Gemini', 'https://generativelanguage.googleapis.com/v1beta', 'gemini'],
  ]) {
    await base.fill(alias);
    assert.equal(await page.locator('#baseUrlSuggestions [data-ic-contract-status="invalid"]').count(), 0);
    await page.locator('#baseUrlSuggestions ic-button').filter({ hasText: name }).click();
    await page.waitForFunction(value => document.querySelector('#baseInput').value === value, expectedUrl);
    await page.locator('#providerSaveStatus').filter({ hasText: /^Saved$/ }).waitFor();
    const saved = saves.at(-1).find(item => item.id === 'gemini');
    assert.equal(saved.base_url, expectedUrl);
    assert.equal(saved.protocol, protocol);
    assert.equal(saved.api_key, undefined, 'Switching to an unrelated address must not copy the old key');
    assert.equal(credentials.has('gemini'), false);
  }

  await base.fill('http://127.0.0.1:54321/custom/v1');
  await base.press('Enter');
  await page.locator('#providerSaveStatus').filter({ hasText: /^Saved$/ }).waitFor();
  assert.equal(saves.at(-1).find(item => item.id === 'gemini').base_url, 'http://127.0.0.1:54321/custom/v1');
  const savedCount = saves.length;
  await base.fill('ftp://invalid.example/v1');
  await base.press('Enter');
  await page.waitForFunction(() => !document.querySelector('#baseInput').checkValidity());
  assert.equal(saves.length, savedCount);
  assert.equal(checks.length, 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.locator('#baseInput[data-ic-contract-status="invalid"], #baseUrlFormField[data-ic-contract-status="invalid"]').count(), 0);
});

async function addPreset(page, query, name) {
  await page.locator('#providerOverview ic-button[onclick="openProviderChooser()"]').click();
  await page.locator('#providerPresetSearch input').fill(query);
  await page.locator('#providerPresets ic-button').filter({ hasText: name }).click();
  await page.waitForFunction(expected => document.querySelector('#providerName').textContent === expected, name);
  await page.locator('#providerEditor').waitFor();
}

async function testKey(page, key) {
  const keyInput = page.locator('#keyInput input');
  if (!await keyInput.isVisible()) await page.locator('#connectionDetails > summary').click();
  await keyInput.fill(key);
  await page.locator('#testUrlBtn').click();
}

for (const [name, protocol, baseUrl] of [
  ['OpenAI', 'openai', 'https://api.openai.com/v1'],
  ['Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta'],
]) {
  test(`${name} lists the 94 returned models immediately after checking a new key`, async t => {
    const { page, checks, discoveries } = await openSettings(t);
    await addPreset(page, name, name);
    await page.locator('#pickerList ic-empty-state').waitFor();
    assert.equal(discoveries.length, 0);
    await testKey(page, `test-${protocol}`);
    await page.locator('#connectionVerificationResult[tone="success"]').filter({ hasText: '94' }).waitFor();
    const label = `${protocol === 'gemini' ? 'Gemini' : 'OpenAI'} image`;
    const image = page.locator(`#pickerList ic-checkbox[label="${label}"]`);
    await image.waitFor();
    assert.equal(await page.locator('#pickerList ic-empty-state').count(), 0);
    assert.equal(await image.getAttribute('checked'), null, 'Discovery must leave unselected models off');
    assert.equal(checks.length, 1);
    assert.equal(checks[0].base_url, baseUrl);
    assert.equal(checks[0].protocol, protocol);
    assert.equal(discoveries.length, 0, 'Checking the connection already returned the catalog');
    await page.locator('#pickerCategoryTabs button[data-value="video"]').click();
    assert.deepEqual(await page.locator('#pickerList ic-checkbox').evaluateAll(rows => rows.map(row => row.title)), [`${protocol}-video-`]);

    await page.reload();
    await page.locator('.provider-open').filter({ hasText: name }).click();
    await image.waitFor();
    assert.equal(discoveries.length, 0, 'A fresh catalog is available on reload');
  });
}

test('A late result cannot replace the catalog for a newer key or discard a manual model', async t => {
  let releaseOldCheck;
  const oldCheck = new Promise(resolve => { releaseOldCheck = resolve; });
  const { page, checks, discoveries, credentials } = await openSettings(t, {
    check: body => body.api_key === 'old-same' ? oldCheck : catalog('openai', 'second'),
    discover: () => catalog('openai', 'third'),
  });
  await addPreset(page, 'OpenAI', 'OpenAI');
  await page.locator('#manualModelToggle').click();
  await page.locator('#manualModelId input').fill('manual-image');
  await page.locator('#manualModelName input').fill('My manually added model');
  await page.locator('#manualModelSubmit').click();
  const manual = page.locator('#pickerList ic-checkbox[label="My manually added model"]');
  await manual.waitFor();
  assert.notEqual(await manual.getAttribute('checked'), null);

  await testKey(page, 'old-same');
  assert.equal(checks.length, 1);
  await testKey(page, 'second-same');
  const latest = page.locator('#pickerList ic-checkbox[label="OpenAI image second"]');
  await latest.waitFor();
  const previous = page.waitForResponse(response => response.url().endsWith('/test-connection')
    && response.request().postDataJSON().api_key === 'old-same');
  releaseOldCheck(catalog('openai', 'old'));
  await previous;
  assert.equal(await page.locator('#pickerList ic-checkbox[label="OpenAI image old"]').count(), 0);
  assert.notEqual(await manual.getAttribute('checked'), null);

  credentials.set('openai', 'external-same');
  await page.reload();
  await page.locator('.provider-open').filter({ hasText: 'OpenAI' }).click();
  await page.locator('#pickerList ic-checkbox[label="OpenAI image third"]').waitFor();
  assert.equal(discoveries.length, 1, 'A key change with the same masked suffix bypasses the cache');
  assert.equal(await latest.count(), 0);
  assert.notEqual(await manual.getAttribute('checked'), null);
});

test('Volcengine can be added on demand and removed as the last provider', async t => {
  const { page, saves } = await openSettings(t);
  await page.evaluate(() => window.StudioI18n.set('en'));
  assert.equal(await page.locator('.provider-summary').count(), 0);
  await addPreset(page, '豆包', 'Volcengine');
  assert.equal((await page.locator('#protocolInput').evaluate(control => control.value)), 'volcengine');
  await page.locator('#providerActionsMenu ic-button[slot="trigger"]').click();
  await page.locator('#deleteBtn').click();
  const confirm = page.locator('#apiActionConfirmation');
  await confirm.locator('[data-ic-confirmation-owned="confirm"]').click();
  await page.locator('#providerOverview').waitFor();
  assert.deepEqual(saves.at(-1), []);
  await page.reload();
  await page.locator('#providerList ic-empty-state').waitFor();
  assert.equal(await page.locator('.provider-summary').count(), 0);
});
