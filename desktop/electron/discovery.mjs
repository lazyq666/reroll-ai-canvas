import {randomUUID} from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'dns-packet';
import {isLabel, isPort, isTeamId} from './config.mjs';
import {isAppVersion} from './health.mjs';
import {isLanIpv4, lanInterfaces} from './network.mjs';

const SERVICE = '_reroll._tcp.local';
const GROUP = '224.0.0.251';
const MAGIC = 'reroll-lan-v1';
const TTL = 15000;
const MAX_HOSTS = 256;
const dnsName = value => value.toLowerCase().replace(/\.$/, '');
const sameEndpoint = (left, right) => left.ip === right.ip && left.port === right.port;
const validHost = host => host && isTeamId(host.team_id) && isLabel(host.team_name) && isLabel(host.host_name)
  && isPort(host.port) && isAppVersion(host.app_version);

function completeDnsRecords(host, token, ip, ttl) {
  const target = token + '.local';
  const instance = token + '.' + SERVICE;
  return [
    {name: SERVICE, type: 'PTR', ttl, data: instance},
    {name: instance, type: 'SRV', flush: true, ttl, data: {target, port: host.port, priority: 0, weight: 0}},
    {name: instance, type: 'TXT', flush: true, ttl, data: [
      'v=1', 'team_id=' + host.team_id, 'team_name=' + host.team_name,
      'host_name=' + host.host_name, 'app_version=' + host.app_version,
    ].map(text => Buffer.from(text))},
    {name: target, type: 'A', flush: true, ttl, data: ip},
  ];
}

function decodeTxt(record) {
  return Object.fromEntries(record.data.map(raw => {
    const text = raw.toString('utf8');
    const separator = text.indexOf('=');
    return [text.slice(0, separator), text.slice(separator + 1)];
  }));
}

export class LanDiscovery {
  #hosts = new Map();
  #host = null;
  #sockets = {};
  #memberships = new Set();
  #timer;
  #active = false;
  #work = Promise.resolve();
  #counter = 0;
  #queryAt = -Infinity;
  #stats = {mdns: {sent: 0, received: 0}, udp: {sent: 0, received: 0}};

  constructor({
    channels = ['mdns', 'udp'], mdnsPort = 5353, udpPort = 18429, interval = 3000,
    interfaces = lanInterfaces, loopback = false, now = () => performance.now(),
  } = {}) {
    Object.assign(this, {channels, mdnsPort, udpPort, interval, interfaces, loopback, now});
  }

  get advertising() {
    return {
      mdns: Boolean(this.#host && this.#sockets.mdns && this.#stats.mdns.online),
      udp: Boolean(this.#host && this.#sockets.udp && this.#stats.udp.online),
    };
  }

  get diagnostics() {
    return structuredClone(this.#stats);
  }

  async start() {
    if (!this.#active) {
      this.#active = true;
      this.#timer = setInterval(() => this.scan().catch(() => {}), this.interval);
      this.#timer.unref();
    }
    await this.scan();
  }

  scan() {
    return this.#enqueue(async () => {
      if (!this.#active) return;
      const interfaces = this.interfaces();
      await this.#syncSockets(interfaces);
      if (this.#host) await this.#announce(this.#host, interfaces);
      else if (performance.now() - this.#queryAt >= Math.min(750, this.interval)) {
        this.#queryAt = performance.now();
        await this.#query(interfaces);
      }
    });
  }

  advertise(host) {
    return this.#enqueue(async () => {
      const previous = this.#host;
      const interfaces = this.interfaces();
      if (host && JSON.stringify(previous?.data) === JSON.stringify(host)) return;
      if (previous) await this.#announce(previous, interfaces, true);
      this.#host = host ? {data: host, token: 'reroll-' + randomUUID()} : null;
      this.#stats.mdns.online = this.#stats.udp.online = false;
      if (!this.#active) return;
      await this.#syncSockets(interfaces);
      if (this.#host) await this.#announce(this.#host, interfaces);
    });
  }

  close({withdraw = true} = {}) {
    this.#active = false;
    clearInterval(this.#timer);
    return this.#enqueue(async () => {
      if (withdraw && this.#host) await this.#announce(this.#host, this.interfaces(), true);
      this.#host = null;
      this.#memberships.clear();
      await Promise.all(Object.values(this.#sockets).map(socket => new Promise(resolve => socket.close(resolve))));
      this.#sockets = {};
      this.#hosts.clear();
      this.#queryAt = -Infinity;
    });
  }

  list() {
    const result = [];
    for (const id of this.#hosts.keys()) {
      const [latest] = this.endpoints(id);
      if (latest) result.push(latest);
    }
    return result.sort((a, b) => a.team_name.localeCompare(b.team_name) || a.team_id.localeCompare(b.team_id));
  }

  endpoints(teamId) {
    const entries = this.#hosts.get(teamId);
    if (!entries) return [];
    const now = this.now();
    for (const [key, item] of entries) if (now >= item.expires) entries.delete(key);
    if (!entries.size) {
      this.#hosts.delete(teamId);
      return [];
    }
    const addresses = new Map();
    for (const {source, order, expires, token, ...item} of [...entries.values()].sort((a, b) => b.order - a.order)) {
      const endpoint = addresses.get(item.ip);
      if (!endpoint) addresses.set(item.ip, {...item, sources: [source]});
      else if (sameEndpoint(endpoint, item)) endpoint.sources.push(source);
    }
    return [...addresses.values()].map(endpoint => ({...endpoint, sources: endpoint.sources.sort()}));
  }

  #enqueue(work) {
    const next = this.#work.then(work);
    this.#work = next.catch(() => {});
    return next;
  }

  #accept(ip) {
    return isLanIpv4(ip) || (this.loopback && ip === '127.0.0.1');
  }

  #observe(host, ip, source, {ttl = TTL, token = null} = {}) {
    if (!validHost(host) || !this.#accept(ip) || host.team_id === this.#host?.data.team_id) return;
    const id = host.team_id.toLowerCase();
    const entries = this.#hosts.get(id) ?? new Map();
    const key = source + ':' + ip;
    if (!ttl) {
      const previous = entries.get(key);
      if (previous && sameEndpoint(previous, {...host, ip}) && previous.token === token) entries.delete(key);
      return;
    }
    this.#stats[source].received++;
    entries.delete(key);
    if (entries.size >= 16) entries.delete(entries.keys().next().value);
    entries.set(key, {
      team_id: id, team_name: host.team_name, host_name: host.host_name, app_version: host.app_version, port: host.port,
      ip, source, token, expires: this.now() + Math.min(ttl, TTL), order: ++this.#counter,
    });
    if (!this.#hosts.has(id)) {
      if (this.#hosts.size >= MAX_HOSTS) this.#hosts.delete(this.#hosts.keys().next().value);
      this.#hosts.set(id, entries);
    }
  }

  async #open(key, port, listener) {
    if (this.#sockets[key]) return;
    const channel = key === 'mdns' ? 'mdns' : 'udp';
    const socket = dgram.createSocket({type: 'udp4', reuseAddr: true});
    socket.on('message', listener);
    await new Promise(resolve => {
      socket.on('error', error => {
        this.#stats[channel].lastError = error.code;
        resolve();
      });
      socket.bind(port, '0.0.0.0', () => {
        if (channel === 'udp') socket.setBroadcast(true);
        else {
          socket.setMulticastTTL(255);
          socket.setMulticastLoopback(true);
        }
        this.#sockets[key] = socket;
        resolve();
      });
    });
    if (!this.#sockets[key]) socket.close();
  }

  async #syncSockets(interfaces) {
    if (this.channels.includes('mdns')) {
      await this.#open('mdns', this.mdnsPort, (bytes, source) => this.#receiveMdns(bytes, source));
      const socket = this.#sockets.mdns;
      if (socket) {
        const ips = new Set(interfaces.map(entry => entry.ip));
        for (const ip of this.#memberships) {
          if (!ips.has(ip)) {
            try { socket.dropMembership(GROUP, ip); } catch {}
            this.#memberships.delete(ip);
          }
        }
        for (const ip of ips) {
          if (this.#memberships.has(ip)) continue;
          try {
            socket.addMembership(GROUP, ip);
            this.#memberships.add(ip);
          } catch (error) {
            this.#stats.mdns.lastError = error.code;
          }
        }
      }
    }
    if (this.channels.includes('udp')) {
      const onMessage = (bytes, source) => this.#receiveUdp(bytes, source);
      if (!this.loopback || this.#host) await this.#open('udp', this.udpPort, onMessage);
      await this.#open('query', 0, onMessage);
    }
  }

  async #send(socket, data, port, ip, channel) {
    if (!socket) return false;
    return new Promise(resolve => socket.send(data, port, ip, error => {
      if (error) this.#stats[channel].lastError = error.code;
      else this.#stats[channel].sent++;
      resolve(!error);
    }));
  }

  async #multicast(interfaces, packet) {
    const socket = this.#sockets.mdns;
    if (!socket) return false;
    let sent = false;
    for (const {ip} of interfaces) {
      if (!this.#memberships.has(ip)) continue;
      try {
        socket.setMulticastInterface(ip);
        sent = await this.#send(socket, packet(ip), this.mdnsPort, GROUP, 'mdns') || sent;
      } catch (error) {
        this.#stats.mdns.lastError = error.code;
      }
    }
    return sent;
  }

  async #broadcast(socket, interfaces, data) {
    let sent = false;
    for (const address of new Set(interfaces.map(entry => entry.broadcast))) {
      sent = await this.#send(socket, data, this.udpPort, address, 'udp') || sent;
    }
    return sent;
  }

  async #query(interfaces) {
    if (this.#sockets.mdns) {
      const packet = dns.encode({type: 'query', questions: [{name: SERVICE, type: 'PTR'}]});
      await this.#multicast(interfaces, () => packet);
    }
    if (this.#sockets.query) {
      await this.#broadcast(this.#sockets.query, interfaces, Buffer.from(JSON.stringify({magic: MAGIC, type: 'discover'})));
    }
  }

  async #announce(host, interfaces, goodbye = false) {
    if (this.#sockets.mdns) {
      const sent = await this.#multicast(interfaces, ip => dns.encode({
        type: 'response', flags: dns.AUTHORITATIVE_ANSWER,
        answers: completeDnsRecords(host.data, host.token, ip, goodbye ? 0 : TTL / 1000),
      }));
      if (!goodbye) this.#stats.mdns.online = sent;
    }
    if (this.#sockets.udp) {
      const data = Buffer.from(JSON.stringify({magic: MAGIC, type: goodbye ? 'goodbye' : 'announce', ...host.data}));
      const sent = await this.#broadcast(this.#sockets.udp, interfaces, data);
      if (!goodbye) this.#stats.udp.online = sent;
    }
  }

  #receiveMdns(bytes, source) {
    if (!this.#active || bytes.length > 9000 || !this.#accept(source.address)) return;
    let packet;
    try { packet = dns.decode(bytes); } catch { return; }
    if (packet.type === 'query') {
      if (this.#host && packet.questions.some(question => dnsName(question.name) === SERVICE)
          && performance.now() - this.#queryAt >= Math.min(750, this.interval)) {
        this.#queryAt = performance.now();
        this.#enqueue(() => this.#host && this.#announce(this.#host, this.interfaces())).catch(() => {});
      }
      return;
    }
    const records = [...packet.answers, ...packet.additionals];
    for (const ptr of records.filter(record => record.type === 'PTR' && dnsName(record.name) === SERVICE)) {
      const instance = dnsName(ptr.data);
      const srv = records.find(record => record.type === 'SRV' && dnsName(record.name) === instance);
      const txt = records.find(record => record.type === 'TXT' && dnsName(record.name) === instance);
      if (!srv || !txt) continue;
      const address = records.find(record => record.type === 'A' && dnsName(record.name) === dnsName(srv.data.target)
        && record.data === source.address);
      if (!address) continue;
      const {v, ...host} = decodeTxt(txt);
      if (v === '1') this.#observe({...host, port: srv.data.port}, address.data, 'mdns', {
        ttl: Math.min(ptr.ttl, srv.ttl, txt.ttl, address.ttl) * 1000, token: instance,
      });
    }
  }

  #receiveUdp(bytes, source) {
    if (!this.#active || bytes.length > 1200 || !this.#accept(source.address)) return;
    let packet;
    try { packet = JSON.parse(bytes); } catch { return; }
    if (packet?.magic !== MAGIC) return;
    if (packet.type === 'discover' && this.#host && this.#sockets.udp) {
      const data = Buffer.from(JSON.stringify({magic: MAGIC, type: 'announce', ...this.#host.data}));
      this.#send(this.#sockets.udp, data, source.port, source.address, 'udp').catch(() => {});
    } else if (['announce', 'goodbye'].includes(packet.type)) {
      this.#observe(packet, source.address, 'udp', {ttl: packet.type === 'goodbye' ? 0 : TTL});
    }
  }
}
