import {hostOrigin, verifyHost} from './health.mjs';

export class MemberConnection {
  #binding;
  #controller;
  #timer;
  #failures = 0;
  #state = {phase: 'idle', endpoint: null};

  constructor({candidates, save, change, healthInterval = 6000, retryInterval = 1800, loopback = false}) {
    Object.assign(this, {candidates, save, change, healthInterval, retryInterval, loopback});
  }

  get state() {
    return this.#state;
  }

  stop() {
    this.#reset();
    this.#binding = undefined;
    this.#set('idle');
  }

  follow(binding) {
    this.#reset();
    this.#binding = binding;
    if (!binding.bound_team_id) {
      this.#set('idle');
      return;
    }
    this.#set('connecting');
    this.#schedule(0);
  }

  async connect(baseUrl, expectedTeamId) {
    const url = hostOrigin(baseUrl, {loopback: this.loopback});
    this.#reset();
    const {signal} = this.#controller;
    try {
      const host = await this.#check(url.href, expectedTeamId, signal);
      signal.throwIfAborted();
      if (!host) throw new Error('The Reroll host is still starting');
      this.#connected(host);
      this.#schedule(this.healthInterval);
    } catch (error) {
      if (!signal.aborted) this.#set('idle');
      throw error;
    }
  }

  #reset() {
    clearTimeout(this.#timer);
    this.#controller?.abort();
    this.#controller = new AbortController();
    this.#failures = 0;
  }

  #set(phase, endpoint = null) {
    this.#state = {phase, endpoint};
    this.change(this.#state);
  }

  #schedule(ms) {
    const {signal} = this.#controller;
    this.#timer = setTimeout(async () => {
      try {
        await this.#tick(signal);
      } catch {
        if (!signal.aborted) this.#set('waiting');
      } finally {
        if (!signal.aborted) this.#schedule(this.#state.endpoint ? this.healthInterval : this.retryInterval);
      }
    }, ms);
    this.#timer.unref();
  }

  async #check(url, teamId, signal) {
    const status = await verifyHost(url, teamId, {loopback: this.loopback, signal});
    return status.stage === 'ready' ? status : null;
  }

  #connected(host) {
    const binding = {
      bound_team_id: host.team_id,
      bound_team_name: host.team_name,
      last_known_url: host.baseUrl,
    };
    if (JSON.stringify(binding) !== JSON.stringify(this.#binding)) this.save(binding);
    this.#binding = binding;
    this.#failures = 0;
    this.#set('connected', host);
  }

  async #tick(signal) {
    const binding = this.#binding;
    if (this.#state.endpoint) {
      const endpoint = this.#state.endpoint;
      const host = await this.#check(endpoint.baseUrl, endpoint.team_id, signal).catch(() => null);
      if (signal.aborted) return;
      if (host) {
        this.#failures = 0;
        if (host.installation_id !== endpoint.installation_id || host.team_name !== endpoint.team_name) this.#connected(host);
        return;
      }
      if (++this.#failures >= 3) this.#set('waiting');
      return;
    }
    let previousIp;
    try { previousIp = hostOrigin(binding.last_known_url, {loopback: this.loopback}).hostname; } catch {}
    // Keeping the address across a port change lets Chromium keep its existing login cookie.
    const candidates = this.candidates(binding.bound_team_id)
      .filter(item => item.team_id === binding.bound_team_id)
      .sort((left, right) => Number(right.ip === previousIp) - Number(left.ip === previousIp));
    const urls = [binding.last_known_url, ...candidates.map(item => `http://${item.ip}:${item.port}/`)];
    for (const url of new Set(urls.filter(Boolean))) {
      const host = await this.#check(url, binding.bound_team_id, signal).catch(() => null);
      if (signal.aborted) return;
      if (host) {
        this.#connected(host);
        return;
      }
    }
    if (this.#state.phase !== 'waiting') this.#set('waiting');
  }
}
