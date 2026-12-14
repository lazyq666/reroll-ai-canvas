const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function harness(response, { location = {}, workspaceSelection } = {}) {
  const redirects = [];
  const events = new Map();
  const source = fs.readFileSync(path.join(__dirname, '../static/js/account-setup.js'), 'utf8');
  const context = {
    window: { StudioI18n: { t: key => key, format: key => key }, addEventListener: (name, listener) => events.set(name, listener),
      location: { ...location, replace: url => redirects.push(url) } },
    document: { getElementById: () => ({ addEventListener() {} }) },
    fetch: typeof response === 'function' ? response : async () => response,
    AbortController, TextDecoder, clearTimeout, setTimeout,
  };
  if (workspaceSelection) {
    Object.defineProperty(context.window, '__REROLL_WORKSPACE_SELECTION__', {
      value: workspaceSelection, configurable: true,
    });
  }
  vm.createContext(context);
  vm.runInContext(source.replace(/  Promise\.all\(\['ic-input'[\s\S]*?\.then\(boot\);/, `
    render = () => {};
    state.queue = ['apimart']; state.drafts.apimart = {key:'fixture-key'};
    window.testSetup = {connectService, request, fail, state, boot, inspectWorkspace};
  `), context);
  return { ...context.window.testSetup, redirects, events, window: context.window };
}

test('expired session during service connection redirects to login, not a provider failure', async () => {
  const h = harness({ok:false,status:401,json:async()=>({detail:'Not authenticated'})});
  await h.connectService();
  assert.deepEqual(h.redirects, ['/login']);
  assert.equal(h.state.error, '');
});

test('provider failure inside a successful stream does not log the user out', async () => {
  let read = false;
  const h = harness({ok:true,status:200,body:{getReader:()=>({read:async()=>read
    ? {done:true} : (read=true,{done:false,value:new TextEncoder().encode('{"stage":"error","code":"connection_failed"}\n')})})}});
  await h.connectService();
  assert.deepEqual(h.redirects, []);
  assert.equal(h.state.error, 'onboarding.connection_failed');
});

test('other protected setup requests retain HTTP status for login recovery', async () => {
  const h = harness({ok:false,status:401,json:async()=>({detail:'Not authenticated'})});
  try { await h.request('/api/admin/onboarding'); } catch(error) { h.fail(error); }
  assert.deepEqual(h.redirects, ['/login']);
});

const localSetup = { hostname: '127.0.0.1', pathname: '/setup' };
const firstSetupResponse = {
  ok: true, status: 200, json: async () => ({ required: true, workspace_configured: false }),
};
const emptyWorkspace = {
  workspace_directory: '/Users/demo/Documents/New Reroll Workspace',
  status: 'empty',
  next_step: 'create_admin',
  message_code: 'setup_workspace_empty',
  message: '此目录可以创建内容工作区；管理员将保存到 Instance State',
};
const existingWorkspace = {
  workspace_directory: '/Users/demo/Documents/Reroll Workspace',
  status: 'existing',
  next_step: 'login',
  message_code: 'setup_workspace_existing_accounts',
  message: '已找到现有内容和可迁移账号；打开后继续使用同一全局账号域',
};

test('a verified desktop selection that arrives after setup boots still offers the inherited login', async () => {
  const h = harness(firstSetupResponse, {location:localSetup});
  await h.boot();
  assert.equal(h.state.step, 0);
  h.events.get('reroll:workspace-selection')({detail:{
    ...existingWorkspace, account_source:'existing_installation', account_count:3, has_model_config:true,
  }});
  assert.equal(h.state.directory, existingWorkspace.workspace_directory);
  assert.equal(h.state.step, 1);
  assert.equal(h.state.inspected.accountCount, 3);
});

test('desktop setup keeps the form loading until the preselected workspace arrives', async () => {
  const h = harness(firstSetupResponse, {location:{...localSetup, hash:'#desktop-workspace'}});
  const ready = h.boot();
  await new Promise(setImmediate);
  assert.equal(h.state.loading, true);
  assert.equal(h.state.inspected, null);
  h.events.get('reroll:workspace-selection')({detail:{
    ...existingWorkspace, account_source:'existing_installation', account_count:16, has_model_config:true,
  }});
  await ready;
  assert.equal(h.state.loading, false);
  assert.equal(h.state.step, 1);
  assert.equal(h.state.inspected.accountCount, 16);
});

for (const [workspaceSelection, expectedStep] of [[emptyWorkspace, 0], [existingWorkspace, 1]]) {
  test(`127.0.0.1 /setup applies the ${workspaceSelection.status} desktop workspace selection`, async () => {
    const h = harness(firstSetupResponse, { location: localSetup, workspaceSelection });
    await h.boot();
    assert.equal(h.state.directory, workspaceSelection.workspace_directory);
    assert.deepEqual({ ...h.state.inspected }, {
      kind: workspaceSelection.status, next: workspaceSelection.next_step,
    });
    assert.equal(h.state.step, expectedStep);
    assert.equal(h.state.error, '');
    assert.equal(Object.hasOwn(h.window, '__REROLL_WORKSPACE_SELECTION__'), false);
  });
}

for (const [description, location] of [
  ['a remote host', { ...localSetup, hostname: '192.0.2.42' }],
  ['the localhost alias', { ...localSetup, hostname: 'localhost' }],
  ['a page with no hostname', { pathname: '/setup' }],
  ['a different local path', { ...localSetup, pathname: '/login' }],
]) {
  test(`setup ignores the desktop workspace selection on ${description}`, async () => {
    const h = harness(firstSetupResponse, { location, workspaceSelection: existingWorkspace });
    await h.boot();
    assert.equal(h.state.directory, '');
    assert.equal(h.state.inspected, null);
    assert.equal(h.state.step, 0);
    assert.equal(h.state.error, '');
    assert.equal(h.window.__REROLL_WORKSPACE_SELECTION__, existingWorkspace);
  });
}

for (const inspection of [existingWorkspace, {
  ...existingWorkspace, account_source:'existing_installation', account_count:3,
  message_code:'setup_workspace_existing_installation',
}]) {
  test(`setup opens accounts from ${inspection.account_source || 'the workspace'} with one confirmation`, async () => {
    const requests = [];
    const h = harness(async (url, options) => {
      requests.push({url, body:JSON.parse(options.body)});
      return {ok:true, status:200, json:async () => inspection};
    });
    h.state.directory = inspection.workspace_directory;
    await h.inspectWorkspace();
    assert.equal(h.state.inspected.next, 'login');
    if(inspection.account_count) assert.equal(h.state.inspected.accountCount, 3);
    assert.deepEqual(h.redirects, []);
    await h.inspectWorkspace();
    assert.deepEqual(requests, ['/api/setup/inspect-workspace', '/api/setup/open-workspace'].map(url => ({
      url, body:{workspace_directory:inspection.workspace_directory},
    })));
    assert.deepEqual(h.redirects, ['/startup']);
  });
}

test('M5 desktop selection can open either existing account source on its first click', async () => {
  for(const message_code of ['setup_workspace_existing_accounts', 'setup_workspace_existing_installation']) {
    const workspaceSelection = {...existingWorkspace, message_code};
    const posts = [];
    const h = harness(async (url, options) => {
      if(url==='/api/setup/status') return firstSetupResponse;
      posts.push({url, body:JSON.parse(options.body)});
      return {ok:true, status:200, json:async () => ({next_step:'continue'})};
    }, {location:localSetup, workspaceSelection});
    await h.boot();
    assert.equal(h.state.step, 1);
    await h.inspectWorkspace();
    assert.deepEqual(posts, [{url:'/api/setup/open-workspace', body:{workspace_directory:workspaceSelection.workspace_directory}}]);
    assert.deepEqual(h.redirects, ['/startup']);
  }
});

test('completed onboarding opens the main shell when setup is revisited', async () => {
  const bodies = {
    '/api/setup/status': {required:false},
    '/api/auth/me': {user:{role:'admin', id:'admin', username:'fixture-admin'}},
    '/api/admin/onboarding': {pending:false},
  };
  const h = harness(async url => ({ok:true, status:200, json:async () => bodies[url]}));
  await h.boot();
  assert.deepEqual(h.redirects, ['/']);
});

function completionHarness(services, failCompletion = false) {
  const handlers = {}, requests = [], redirects = [], removed = [];
  const source = fs.readFileSync(path.join(__dirname, '../static/js/account-setup.js'), 'utf8');
  const context = {
    window: { StudioI18n: { t: key => key, format: key => key }, addEventListener() {},
      location: { assign: url => redirects.push(url), replace: url => redirects.push(url) } },
    document: { querySelectorAll: () => [], getElementById: id => ['start-creating', 'ready'].includes(id)
      ? {addEventListener: (_, handler) => { handlers[id] = handler; }} : null },
    sessionStorage: {removeItem: key => removed.push(key), getItem: () => null},
    fetch: async (url, options) => {
      requests.push({url, body: options.body && JSON.parse(options.body)});
      if(url.endsWith('/complete')) return {ok:!failCompletion, status:failCompletion?409:200,
        json:async()=>failCompletion?{detail:{code:'no_source'}}:{next_url:'/'}};
      return {ok:true, status:200, json:async()=>url==='/api/setup/status'?{required:false}
        :url==='/api/auth/me'?{user:{id:'admin',role:'admin',username:'designer'}}
        :{pending:true,services:{},workspace:{}}};
    },
    AbortController, TextDecoder, clearTimeout, setTimeout,
  };
  vm.createContext(context);
  vm.runInContext(source.replace(/  Promise\.all\(\['ic-input'[\s\S]*?\.then\(boot\);/, `
    render = () => {}; state.step=4; state.loading=false;
    window.testSetup={state,bind};
  `), context);
  const {state,bind}=context.window.testSetup;
  state.connected=services;bind();
  return {state,handlers,requests,redirects,removed};
}

test('zero-source completion explicitly defers and duplicate clicks do not submit twice', async () => {
  const h=completionHarness({});
  await Promise.all([h.handlers['start-creating'](),h.handlers['start-creating']()]);
  assert.deepEqual(h.requests,[{url:'/api/admin/onboarding/complete',body:{intent:'defer'}}]);
  assert.deepEqual(h.redirects,['/']);
  assert.equal(h.removed.length,1);
});

test('connected completion preserves the normal source verification intent', async () => {
  const h=completionHarness({apimart:{count:1}});
  await h.handlers['start-creating']();
  assert.equal(h.requests[0].body.intent,'connected');
  assert.deepEqual(h.redirects,['/']);
});

test('invalidated connected service refreshes readiness without silently deferring', async () => {
  const h=completionHarness({apimart:{count:1}},true);
  await h.handlers['start-creating']();
  assert.equal(h.requests.filter(item=>item.url.endsWith('/complete')).length,1);
  assert.equal(h.requests[0].body.intent,'connected');
  assert.deepEqual(h.redirects,[]);
  assert.deepEqual(h.removed,[]);
  assert.equal(h.state.step,2);
  assert.equal(Object.keys(h.state.connected).length,0);
  assert.equal(h.state.busy,false);
});
