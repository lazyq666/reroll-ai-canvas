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

async function openSettings(t, { check, discover, width = 1440, initial = [], keys = {} } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  t.after(() => context.close());
  await context.route('**/*', route => new URL(route.request().url()).origin === new URL(url).origin
    ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  let providers = initial;
  const saves = [];
  const checks = [];
  const discoveries = [];
  let visibility = {};
  const credentials = new Map(Object.entries(keys));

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
  await page.locator(initial.length ? '.provider-open' : '#providerList ic-empty-state').first().waitFor();
  return { page, saves, checks, discoveries, credentials };
}

const httpPresets = [
  ['openai', 'ChatGPT', 'OpenAI', 'https://api.openai.com/v1', 'openai'],
  ['apimart', 'APIB', 'APIMart', 'https://api.apimart.ai/v1', 'apimart'],
  ['volcengine', '火山', 'Volcengine', 'https://ark.cn-beijing.volces.com/api/v3', 'volcengine'],
  ['deepseek', '深度求索', 'DeepSeek', 'https://api.deepseek.com', 'openai'],
  ['openrouter', 'Open Router', 'OpenRouter', 'https://openrouter.ai/api/v1', 'openai'],
  ['siliconflow', '硅基流动', 'SiliconFlow', 'https://api.siliconflow.cn/v1', 'openai'],
  ['dashscope', '通义千问', 'DashScope', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'openai'],
  ['zhipu', '智谱', 'Zhipu', 'https://open.bigmodel.cn/api/paas/v4', 'openai'],
  ['gemini', '谷歌', 'Google Gemini', 'https://generativelanguage.googleapis.com/v1beta', 'gemini'],
];

test('Opening and reselecting existing HTTP presets fills only blank addresses without duplicates', async t => {
  const initial = httpPresets.map(([id, , name, , protocol], index) => ({
    id, name, protocol, base_url: [undefined, '', '  '][index % 3],
  }));
  const { page } = await openSettings(t, { initial });
  await page.evaluate(() => window.StudioI18n.set('en'));
  const back = page.locator('ic-button[onclick="closeProviderEditor()"]');
  const base = page.locator('#baseInput input');
  await page.locator('.provider-open').filter({ hasText: 'OpenAI' }).click();
  await page.locator('#providerEditor').waitFor();
  assert.equal(await base.inputValue(), 'https://api.openai.com/v1');
  await back.click();
  for (const [, alias, name, expectedUrl] of httpPresets) {
    await addPreset(page, alias, name);
    assert.equal(await base.inputValue(), expectedUrl, name);
    await back.click();
    assert.equal(await page.locator('.provider-summary').count(), initial.length);
  }
});

test('CLI providers and unknown compatible services do not inherit HTTP addresses', async t => {
  const { page } = await openSettings(t, { initial: [
    { id: 'local', name: 'Gemini', protocol: 'gemini-cli' },
    { id: 'unknown', name: 'Unknown', protocol: 'openai' },
  ] });
  for (const id of ['local', 'unknown']) {
    await page.locator(`.provider-summary[data-provider-id="${id}"] .provider-open`).click();
    await page.locator('#providerEditor').waitFor();
    assert.equal(await page.locator('#baseInput input').inputValue(), '');
    assert.equal(await page.locator('#baseUrlSuggestions').isVisible(), false);
    await page.locator('ic-button[onclick="closeProviderEditor()"]').click();
  }
});

test('Resetting an existing relay restores the official URL and drops its key', async t => {
  const relay = 'https://relay.example.test/custom/v1';
  const { page, credentials, saves, checks } = await openSettings(t, {
    initial: [{ id: 'openai', name: 'OpenAI', protocol: 'openai', base_url: relay }],
    keys: { openai: 'relay-test-key' },
  });
  await page.evaluate(() => window.StudioI18n.set('en'));
  await addPreset(page, 'OpenAI', 'OpenAI');
  await page.locator('#connectionDetails > summary').click();
  const base = page.locator('#baseInput input');
  assert.equal(await base.inputValue(), relay);
  await base.fill('https://relay.example.test:443/another/v1');
  await base.press('Enter');
  await page.locator('#providerSaveStatus').filter({ hasText: /^Saved$/ }).waitFor();
  assert.equal(credentials.has('openai'), true);
  await base.fill('');
  await base.press('Enter');
  await page.locator('#providerSaveStatus').filter({ hasText: /^Saved$/ }).waitFor();
  assert.equal(await base.inputValue(), 'https://api.openai.com/v1');
  assert.equal(saves.at(-1)[0].base_url, 'https://api.openai.com/v1');
  assert.equal(saves.at(-1)[0].clear_key, true);
  assert.equal(saves.at(-1)[0].api_key, undefined);
  assert.equal(credentials.has('openai'), false);
  await page.locator('#testUrlBtn').click();
  assert.equal(checks.length, 0);
});

test('A key without a saved origin never unlocks the filled-in address', async t => {
  const { page, saves, credentials, discoveries, checks } = await openSettings(t, {
    initial: [{ id: 'openai', name: 'OpenAI', base_url: '  ', protocol: 'openai' }],
    keys: { openai: 'orphan-test-key' },
  });
  await page.evaluate(() => window.StudioI18n.set('en'));
  await page.locator('.provider-open').click();
  await page.locator('#providerEditor').waitFor();
  assert.equal(await page.locator('#connectionDetails').evaluate(el => el.open), true);
  assert.equal(await page.locator('#baseInput input').inputValue(), 'https://api.openai.com/v1');
  await page.locator('#testUrlBtn').click();
  assert.equal(checks.length, 0);
  assert.equal(discoveries.length, 0);
  await page.locator('#nameInput input').fill('Team OpenAI');
  await page.locator('#nameInput input').press('Enter');
  await page.locator('#providerSaveStatus').filter({ hasText: /^Saved$/ }).waitFor();
  assert.equal(saves.at(-1)[0].clear_key, true);
  assert.equal(credentials.has('openai'), false);
});

test('Custom names offer an exact, opt-in match only while the URL is empty', async t => {
  const { page, saves } = await openSettings(t, { width: 390 });
  await page.evaluate(() => window.StudioI18n.set('en'));
  await page.locator('#providerOverview ic-button[onclick="openProviderChooser()"]').click();
  await page.locator('#providerPresets ic-button').filter({ hasText: 'Custom provider' }).click();
  await page.locator('#providerEditor').waitFor();
  const base = page.locator('#baseInput input');
  const name = page.locator('#nameInput input');
  const options = page.locator('#baseUrlSuggestions ic-button');
  const saved = page.locator('#providerSaveStatus').filter({ hasText: /^Saved$/ });
  for (const partial of ['Open', 'OpenAI proxy', '谷', 'GPT CLI', 'Unknown']) {
    await name.fill(partial);
    assert.equal(await options.count(), 0);
    assert.equal(await base.inputValue(), '');
  }
  await name.fill('OpenAI');
  assert.equal(await options.count(), 1);
  await name.fill('OpenAI proxy');
  assert.equal(await options.count(), 0);
  await name.fill('谷歌');
  assert.equal(await base.inputValue(), '');
  await options.filter({ hasText: 'Google Gemini' }).click();
  await saved.waitFor();
  const custom = saves.at(-1)[0];
  assert.equal(custom.id, 'custom-api');
  assert.equal(custom.base_url, 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(custom.protocol, 'gemini');
  const relay = 'https://relay.example.test/v1';
  await base.fill(relay);
  await base.press('Enter');
  await saved.waitFor();
  await name.fill('ChatGPT');
  await name.press('Enter');
  await saved.waitFor();
  assert.equal(await options.count(), 0);
  assert.equal(await base.inputValue(), relay);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('A draft key entered before an address cannot follow a name suggestion', async t => {
  const { page, saves } = await openSettings(t, {
    initial: [{ id: 'custom-api', name: 'ChatGPT', protocol: 'openai', base_url: '' }],
  });
  await page.evaluate(() => window.StudioI18n.set('en'));
  await page.locator('.provider-open').click();
  await page.locator('#keyInput input').fill('unbound-draft');
  await page.locator('#baseUrlSuggestions ic-button').filter({ hasText: 'OpenAI' }).click();
  await page.locator('#providerSaveStatus').filter({ hasText: /^Saved$/ }).waitFor();
  assert.ok(saves.every(save => !save[0].api_key));
  assert.equal(saves.at(-1)[0].base_url, 'https://api.openai.com/v1');
});

test('Both provider searches recognize aliases and fill the Base URL and protocol', async t => {
  const { page, saves, checks, credentials } = await openSettings(t, { width: 390 });
  await page.evaluate(() => window.StudioI18n.set('en'));
  await addPreset(page, '谷歌', 'Google Gemini');
  const base = page.locator('#baseInput input');
  assert.equal(await base.inputValue(), 'https://generativelanguage.googleapis.com/v1beta');
  await testKey(page, 'test-google-key');
  await page.locator('#connectionVerificationResult[tone="success"]').waitFor();

  for (const [, alias, name, expectedUrl, protocol] of httpPresets) {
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

test('Codex and Dreamina distinguish failed checks from missing tools', async t => {
  const { page } = await openSettings(t, {
    width: 390,
    initial: ['codex', 'jimeng'].map(id => ({ id, name: id === 'codex' ? 'OpenAI CLI' : 'Dreamina CLI',
      protocol: id, enabled: true, image_models: ['auto'], chat_models: [], video_models: [] })),
  });
  let result = { status: 503, json: { detail: 'unavailable' } };
  await page.route('**/api/codex/status', route => route.fulfill(result));
  await page.route('**/api/jimeng/status', route => route.fulfill(result));
  await page.locator('.provider-open').filter({ hasText: 'Dreamina CLI' }).click();
  await page.locator('#jimengCliStatus').filter({ hasText: '检测失败' }).waitFor();
  await page.locator('ic-button[onclick="closeProviderEditor()"]').click();
  await page.locator('.provider-open').filter({ hasText: 'OpenAI CLI' }).click();
  const badge = page.locator('#codexCliStatus');
  const check = page.locator('#codexCliPanel ic-button').filter({ hasText: '检测 CLI' });
  await badge.filter({ hasText: '检测失败' }).waitFor();
  for (const [json, label] of [
    [{ installed: false, message: '请先安装' }, '未安装'],
    [{ installed: false, path: '/bin/codex', message: '无法启动' }, '检测失败'],
    [{ installed: true, logged_in: false }, '未登录'],
    [{ installed: true, logged_in: true, version: 'codex-cli 1.2.3' }, '已登录'],
  ]) {
    result = { json };
    await check.click();
    await badge.filter({ hasText: label }).waitFor();
  }
  await page.locator('#codexCliInfo').filter({ hasText: 'codex-cli 1.2.3' }).waitFor();
  assert.doesNotMatch(await page.locator('#codexCliPanel').innerText(), /请先安装|无法启动/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('Antigravity distinguishes a missing CLI, sign-out and check failures and clears stale hints', async t => {
  const { page } = await openSettings(t, {
    width: 390,
    initial: [{ id: 'gemini-cli', name: 'Antigravity CLI', protocol: 'gemini-cli', enabled: true,
      image_models: ['auto'], chat_models: ['auto'], video_models: [] }],
  });
  let state = 'not_installed';
  await page.route('**/api/gemini-cli/accounts', route => route.fulfill({ json: {
    accounts: [{ id: 'local', state, email: state === 'ready' ? 'local@example.test' : '' }],
    auto: false, pending: false,
  } }));
  await page.route('**/api/gemini-cli/status', route => route.fulfill({ json: {
    installed: state !== 'not_installed', logged_in: state === 'ready' ? true : state === 'signed_out' ? false : null,
    provider: 'antigravity', version: '1.5.32', path: '/usr/local/bin/agy',
  } }));
  await page.locator('.provider-open').filter({ hasText: 'Antigravity CLI' }).click();
  const badge = page.locator('#geminiCliStatus');
  const panel = page.locator('#geminiCliPanel');
  const check = panel.locator('ic-button').filter({ hasText: '检测 CLI' });
  await badge.filter({ hasText: '未安装' }).waitFor();
  assert.doesNotMatch(await panel.innerText(), /无法确认登录/);
  assert.equal(await page.locator('#agyAdd').isVisible(), false);
  for (const [next, label] of [['signed_out', '未登录'], ['unavailable', '检测失败'], ['ready', '已登录']]) {
    state = next;
    await check.click();
    await badge.filter({ hasText: label }).waitFor();
    assert.doesNotMatch(await panel.innerText(), /请先安装|未安装/);
  }
  await page.locator('#agyAccountList').filter({ hasText: 'local@example.test' }).waitFor();
  await page.locator('#geminiCliInfo').filter({ hasText: '1.5.32' }).waitFor();
  assert.equal(await page.locator('#agyAdd').isVisible(), true);
  assert.doesNotMatch(await panel.innerText(), /无法确认登录|检测失败/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  // A CLI removed after the panel opened must invalidate both the account and version.
  await page.route('**/api/gemini-cli/accounts', route => route.fulfill({
    status: 409, json: { detail: { code: 'agy_not_installed' } },
  }));
  await page.locator('#agyAdd').click();
  await page.locator('#agyMessage').filter({ hasText: '请先安装' }).waitFor();
  assert.equal(await badge.innerText(), '未安装');
  assert.doesNotMatch(await panel.innerText(), /local@example|1\.5\.32|已登录/);
});

test('Antigravity account switches persist, move the primary badge and roll back failed saves', async t => {
  const { page, saves } = await openSettings(t, {
    width: 390,
    initial: [{ id: 'gemini-cli', name: 'Antigravity CLI', protocol: 'gemini-cli', enabled: true,
      image_models: ['auto'], chat_models: ['auto'], video_models: [] }],
  });
  const accounts = [
    { id: 'local', email: 'local@example.test', state: 'ready' },
    { id: '1'.repeat(32), email: 'second.subscription@example.test', state: 'ready', enabled: true, keychain_notice: true },
  ];
  const changes = [];
  let reject = false;
  await page.route('**/api/gemini-cli/accounts', async route => {
    if (route.request().method() === 'POST') {
      const change = route.request().postDataJSON();
      changes.push(change);
      if (reject) return route.fulfill({ status: 409, json: { detail: { code: 'agy_busy' } } });
      accounts.find(a => a.id === change.account).enabled = change.enabled;
    }
    const visible = accounts.map(a => a.enabled === false ? {id:a.id, enabled:false, state:'disabled'} : a);
    await route.fulfill({ json: { accounts: visible, auto: true, pending: false } });
  });
  const open = page.locator('.provider-open').filter({ hasText: 'Antigravity CLI' });
  const rows = page.locator('.agy-account');
  const switches = rows.locator('ic-switch');
  const readSwitches = () => switches.evaluateAll(items => items.map(el => el.checked));
  await open.click();
  await rows.last().filter({ hasText: accounts[1].email }).waitFor();
  assert.deepEqual(await readSwitches(), [true, true]);
  assert.match(await switches.first().getAttribute('label'), /local@example\.test/);
  await switches.first().click();
  await rows.last().locator('ic-badge').waitFor();
  await page.locator('#agyMessage').filter({hasText:'钥匙串'}).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.evaluate(() => window.StudioI18n.set('en'));
  await page.locator('#agyMessage').filter({hasText:'Keychain'}).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.evaluate(() => window.StudioI18n.set('zh'));
  assert.deepEqual(changes[0], { action: 'enable', account: 'local', enabled: false });
  assert.equal(await rows.first().locator('ic-badge,ic-button').count(), 0);
  assert.equal(await page.locator('#agyAuto').evaluate(el => el.disabled), true);
  await switches.last().click();
  await page.locator('#geminiCliStatus').filter({ hasText: '全部停用' }).waitFor();
  assert.equal(await page.locator('#agyMessage').isVisible(), false);
  assert.equal(await rows.locator('ic-badge').count(), 0);
  await page.reload();
  await open.click();
  await page.locator('#geminiCliStatus').filter({ hasText: '全部停用' }).waitFor();
  assert.deepEqual(await readSwitches(), [false, false]);
  await switches.first().click();
  await rows.first().locator('ic-badge').waitFor();
  reject = true;
  await switches.first().click();
  await page.locator('#agyMessage').filter({ hasText: '正在使用' }).waitFor();
  assert.deepEqual(await readSwitches(), [true, false]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(saves, []);
});

test('Antigravity accounts use the local sign-in panel and switch independently of provider keys', async t => {
  const { page, saves } = await openSettings(t, {
    width: 390,
    initial: [{ id: 'gemini-cli', name: 'Antigravity CLI', protocol: 'gemini-cli', enabled: true,
      image_models: ['auto'], chat_models: ['auto'], video_models: [] }],
  });
  const account = { id: 'local', email: 'local@example.test', state: 'ready' };
  const backup = { id: '1'.repeat(32), email: 'backup@example.test', state: 'ready' };
  const state = { accounts: [account], auto: false, pending: false };
  const changes = [];
  await page.route('**/api/gemini-cli/accounts', async route => {
    const request = route.request();
    if (request.method() === 'POST') {
      const { action, account: id, enabled } = request.postDataJSON();
      changes.push(action);
      if (action === 'add') state.pending = true;
      if (action === 'primary') state.accounts.sort((a, b) => Number(b.id === id) - Number(a.id === id));
      if (action === 'auto') state.auto = enabled;
      if (action === 'remove') state.accounts = state.accounts.filter(a => a.id !== id);
    } else if (state.pending) {
      state.pending = false;
      state.accounts.push(backup);
      state.auto = true;
      account.until = { image: Date.now() / 1000 + 3600 };
    }
    await route.fulfill({ json: state });
  });
  await page.locator('.provider-open').filter({ hasText: 'Antigravity CLI' }).click();
  await page.locator('#agyAdd').click();
  await page.locator('#agyMessage').filter({ hasText: 'Google' }).waitFor();
  await page.locator('.agy-account').filter({ hasText: backup.email }).waitFor();
  await page.locator('#agyAccountList .agy-state').waitFor();
  assert.equal(await page.locator('#agyAuto').evaluate(el => el.checked), true);
  await page.locator('#agyAuto').click();
  await page.waitForFunction(() => !document.getElementById('agyAuto').disabled);
  assert.equal(state.auto, false);
  await page.locator('.agy-account ic-button').click();
  await page.locator('.agy-account').first().filter({ hasText: backup.email }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.evaluate(() => window.StudioI18n.set('en'));
  await page.locator('#agyAdd').filter({ hasText: 'Add account' }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator('.agy-account ic-icon-button').click();
  await page.locator('#apiActionConfirmation [data-ic-confirmation-owned="confirm"]').click();
  await page.locator('#agyAuto').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.agy-account').count(), 1);
  assert.deepEqual(changes, ['add', 'auto', 'primary', 'remove']);
  assert.deepEqual(saves, []);
});
