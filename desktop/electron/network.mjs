import net from 'node:net';
import {networkInterfaces} from 'node:os';
import {DEFAULT_HOST_PORT, isPort} from './config.mjs';

const virtual = /^(?:lo\d*$|utun|ipsec|tun\d|tap\d|docker|veth|vmnet|vboxnet|virbr|br-|bridge\d|awdl|llw|wg\d|zt)|virtual|vpn|wireguard|tailscale|zerotier|hyper-v|loopback/i;
const int = address => address.split('.').reduce((value, octet) => (value << 8) | Number(octet), 0);
const dotted = value => [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');

export function isLanIpv4(ip) {
  if (!net.isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a > 0 && a < 224 && a !== 127 && !(a === 169 && b === 254)
    && !(a === 198 && (b === 18 || b === 19));
}

export function lanInterfaces(interfaces = networkInterfaces()) {
  const results = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    if (virtual.test(name)) continue;
    for (const {address, netmask, internal} of entries ?? []) {
      if (internal || !isLanIpv4(address) || !net.isIPv4(netmask)) continue;
      const broadcast = dotted(int(address) | ~int(netmask));
      results.push({name, ip: address, broadcast});
    }
  }
  return results;
}

async function canBind(port, host) {
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once('error', error => {
      if (['EADDRINUSE', 'EACCES'].includes(error.code)) resolve(false);
      else reject(error);
    });
    server.listen({host, port, exclusive: true}, () => server.close(error => {
      if (error) reject(error);
      else resolve(true);
    }));
  });
}

export async function findAvailablePort(first = DEFAULT_HOST_PORT, count = 100) {
  if (!isPort(first)) throw new Error('Invalid host port');
  const limit = Math.min(first + count, 65536);
  for (let port = first; port < limit; port++) {
    if (await canBind(port, '0.0.0.0') && await canBind(port, '127.0.0.1')) return port;
  }
  throw new Error('No local host port is available');
}
