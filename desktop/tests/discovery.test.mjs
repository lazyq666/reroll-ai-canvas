import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import dgram from 'node:dgram';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {LanDiscovery} from '../electron/discovery.mjs';

async function freeUdpPort() {
  const socket = dgram.createSocket('udp4');
  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function until(predicate, timeout = 2400) {
  const start = Date.now();
  do {
    const value = predicate();
    if (value) return value;
    await delay(30);
  } while (Date.now() - start < timeout);
  assert.fail('No matching discovery packet arrived');
}

for (const channel of ['mdns', 'udp']) {
  test(`${channel} discovers a real datagram, updates team A → B and expires the old observation`, async t => {
    let now = 0;
    const port = await freeUdpPort();
    const options = {
      channels: [channel], mdnsPort: port, udpPort: port, interval: 80,
      interfaces: () => [{name: 'lo0', ip: '127.0.0.1', broadcast: '127.0.0.1'}],
      loopback: true, now: () => now,
    };
    const member = new LanDiscovery(options);
    const host = new LanDiscovery(options);
    t.after(() => Promise.all([member.close(), host.close()]));
    await member.start();
    await host.start();
    const team = {team_id: randomUUID(), team_name: 'LAN fixture', host_name: 'Host', app_version: '2026.12.13.3'};
    await host.advertise({...team, port: 18420});
    assert.deepEqual((await until(() => member.list().find(item => item.port === 18420))).sources, [channel]);
    now = 50;
    await host.advertise({...team, port: 18421});
    await until(() => member.list()[0]?.port === 18421);
    assert.equal(member.list().length, 1);
    assert.deepEqual(member.endpoints(team.team_id).map(item => item.port), [18421]);
    // Simulate a connection disappearing without a goodbye.
    await host.close({withdraw: false});
    now += 15001;
    assert.deepEqual(member.list(), []);
  });
}
