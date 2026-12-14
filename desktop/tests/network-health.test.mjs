import assert from 'node:assert/strict';
import {once} from 'node:events';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import {findAvailablePort, lanInterfaces} from '../electron/network.mjs';
import {verifyHost} from '../electron/health.mjs';

const teamId = 'f14775ac-d2b9-4920-886f-162599090081';
const response = {
  team_id: teamId, team_name: 'Design', stage: 'ready',
  app_version: '2026.12.13.3', installation_id: '0123456789abcdef01234567',
};

async function listen(server, host = '127.0.0.1') {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

test('physical IPv4 excludes virtual adapters, link-local and benchmarking space', () => {
  const ip = (address, netmask = '255.255.255.0') => ({family: 'IPv4', address, netmask});
  assert.deepEqual(lanInterfaces({
    en0: [ip('192.168.1.42'), ip('169.254.1.1')],
    en1: [ip('198.19.1.4'), ip('10.0.0.5', '255.255.0.0')],
    lo0: [{...ip('127.0.0.1'), internal: true}],
    'vEthernet (WSL)': [ip('172.27.0.1')],
    'Tailscale Tunnel': [ip('100.100.100.104')],
    docker0: [ip('172.19.0.1')],
    utun4: [ip('192.168.3.5')],
  }), [
    {name: 'en0', ip: '192.168.1.42', broadcast: '192.168.1.255'},
    {name: 'en1', ip: '10.0.0.5', broadcast: '10.0.255.255'},
  ]);
});

test('port probe skips a loopback listener and selects a wildcard-bindable port', async t => {
  const busy = net.createServer();
  t.after(() => busy.close());
  const first = await listen(busy);
  const selected = await findAvailablePort(first);
  assert.ok(selected > first && selected < first + 100);
  const verified = net.createServer().listen({host: '0.0.0.0', port: selected});
  await once(verified, 'listening');
  verified.close();
});

test('health verifies all four stages with broken proxies and rejects bad identity, redirects and timeouts', async t => {
  let stage = 'starting';
  let mode = 'status';
  const server = http.createServer((request, reply) => {
    assert.equal(request.url, '/api/runtime/status');
    if (mode === 'redirect') return reply.writeHead(302, {Location: '/private'}).end();
    if (mode === 'timeout') return;
    if (mode === 'invalid') return reply.end('invalid');
    const status = {...response, stage, lan_port: server.address().port};
    if (mode === 'wrong-port') status.lan_port++;
    if (mode === 'wrong-installation') status.installation_id = 'invalid';
    if (mode === 'wrong-version') status.app_version = '';
    reply.end(JSON.stringify(status));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${await listen(server)}/`;
  const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'];
  const saved = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  }));
  for (const key of keys) process.env[key] = 'http://127.0.0.1:1';
  for (stage of ['starting', 'setup_required', 'recovery_required', 'ready']) {
    assert.equal((await verifyHost(url, teamId)).stage, stage);
  }
  await assert.rejects(verifyHost(url, 'f14775ac-d2b9-4920-886f-162599090082'), {code: 'TEAM_MISMATCH'});
  stage = 'unsupported';
  await assert.rejects(verifyHost(url, teamId), {code: 'INVALID_STATUS'});
  stage = 'ready';
  for (mode of ['invalid', 'wrong-port', 'wrong-installation', 'wrong-version']) {
    await assert.rejects(verifyHost(url), {code: 'INVALID_STATUS'});
  }
  mode = 'redirect';
  await assert.rejects(verifyHost(url), {code: 'HTTP_STATUS'});
  mode = 'timeout';
  await assert.rejects(verifyHost(url, teamId, {timeout: 30}), {code: 'UNREACHABLE'});
});

test('the HTTPS health check sends TLS directly to the host with HTTPS_PROXY set', async t => {
  let handshake = false;
  const endpoint = net.createServer(socket => {
    socket.once('data', data => {
      handshake = data[0] === 0x16;
      socket.destroy(); // The fixture only observes TLS ClientHello.
    });
  });
  t.after(() => endpoint.close());
  const port = await listen(endpoint);
  const previous = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
  t.after(() => {
    if (previous === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = previous;
  });
  await assert.rejects(verifyHost(`https://127.0.0.1:${port}/`), {code: 'UNREACHABLE'});
  assert.equal(handshake, true);
});
