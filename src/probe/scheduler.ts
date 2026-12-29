import { Chain, mergeRoster } from "../source/chain.js";
import { fetchConfigSource, type Source } from "../source/fetcher.js";
import { Scorer } from "../store/scorer.js";
import type { Config, EndpointState } from "../types.js";
import type { EndpointStore } from "../store/endpointStore.js";
import { pingEndpoint } from "./pinger.js";
import { handshakeEndpoint } from "./handshaker.js";

export class ProbeScheduler {
  private store: EndpointStore;
  private config: Config;
  private logger: { info: (msg: string) => void; error: (msg: string) => void };
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private handshakeTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = false;
  private source?: Source;
  private chain: Chain;
  private refreshing?: Promise<void>;
  private sourceTimer?: ReturnType<typeof setInterval>;
  private reloadAt = 0;
  private retryAt = 0;

  constructor(
    store: EndpointStore,
    config: Config,
    logger: { info: (msg: string) => void; error: (msg: string) => void }
  ) {
    this.store = store;
    this.chain = new Chain(store.validatorLimits);
    this.config = config;
    store.validatorLimits.sharedAddress = config.forward.sharedAddress ?? false;
    store.validatorLimits.sharedUrls = new Set(config.forward.sharedAddressUrls);
    this.logger = logger;
  }

  // Only serve mode owns discovery. Probe-only callers can supply a fixed store.
  async discover() {
    await this.refresh(true);
    const interval = this.config.source.chain ? Math.max(2, this.config.probe.pingIntervalSec)
      : this.config.source.refreshIntervalSec;
    this.sourceTimer = setInterval(() => void this.refresh(), interval * 1000);
  }

  refresh(force = false): Promise<void> {
    if (this.refreshing) return force ? this.refreshing.then(() => this.refresh(true)) : this.refreshing;
    this.refreshing = this.update(force).catch(error => {
      this.store.setSourceError(error.message);
      this.logger.error(`Source refresh failed: ${error.message}`);
    }).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async update(force: boolean) {
    const { source } = this.config;
    const reload = force || !this.source || Date.now() >= this.reloadAt;
    if (reload) {
      this.source = await fetchConfigSource(source.url);
      this.reloadAt = Date.now() + source.refreshIntervalSec * 1000;
    }
    const input = this.source!;
    let next = mergeRoster(input);
    let failure;
    if (source.chain) {
      if (!reload && Date.now() < this.retryAt) return;
      try { next = await this.chain.read(input, reload); }
      catch (err) {
        next = this.chain.current(input);
        failure = err;
        this.retryAt = Date.now() + 10000;
      }
    }
    this.store.bootstrapFallback = !!source.chain && this.chain.fallback;
    const previous = new Set(this.store.getAll());
    this.store.updateEndpoints(next, !failure);
    const added = this.store.getAll().filter(state => !previous.has(state));
    if (added.length && this.running && (!force || failure)) {
      void this.runNow(added).catch(err => this.logger.error(`Initial probes failed: ${err.message}`));
    }
    if (failure) throw failure;
    this.store.setSourceError(null);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;

    this.pingTimer = setInterval(() => {
      this.runPingCycle().catch((err) =>
        this.logger.error(`Ping cycle error: ${err.message}`)
      );
    }, this.config.probe.pingIntervalSec * 1000);

    this.handshakeTimer = setInterval(() => {
      this.runHandshakeCycle().catch((err) =>
        this.logger.error(`Handshake cycle error: ${err.message}`)
      );
    }, this.config.probe.handshakeIntervalSec * 1000);
  }

  stop(): void {
    this.running = false;
    this.stopped = true;
    clearInterval(this.sourceTimer);
    for (const timer of this.retryChecks.values()) clearTimeout(timer);
    this.retryChecks.clear();
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.handshakeTimer) {
      clearInterval(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  async runNow(endpoints = this.store.getAll()): Promise<void> {
    await Promise.all([this.runPingCycle(endpoints), this.runHandshakeCycle(endpoints)]);
    new Scorer(this.config).recalculate(this.store);
  }

  private async runPingCycle(endpoints = this.store.getAll()): Promise<void> {
    if (endpoints.length === 0) {
      this.logger.info("Ping cycle: no endpoints");
      return;
    }

    const results = await Promise.all(
      endpoints.map(async (state) => {
        try {
          const started = performance.now();
          if (!this.store.validatorLimits.control(state.endpoint.url)) return;
          const result = await pingEndpoint(
            state.endpoint.url,
            this.config.probe.pingTimeoutMs
          );
          if (this.store.getByUrl(state.endpoint.url) === state) {
            this.store.recordPing(state.endpoint.url, result, started);
          }
          return { url: state.endpoint.url, success: result.reachable };
        } catch (err: any) {
          this.logger.error(`Ping failed for ${state.endpoint.url}: ${err.message}`);
          return { url: state.endpoint.url, success: false };
        }
      })
    );

    const sampled = results.filter(r => r !== undefined);
    const successes = sampled.filter(r => r.success).length;
    const failures = sampled.length - successes;
    this.logger.info(
      `Ping cycle: ${sampled.length} probed, ${successes} success, ${failures} failure`
    );
  }

  private retryChecks = new Map<EndpointState, ReturnType<typeof setTimeout>>();
  private checks = new WeakMap<EndpointState, Promise<void>>();

  recheck(state: EndpointState, delay = 1000) {
    if (this.checks.has(state) || this.retryChecks.has(state)) return;
    state.rechecking = true;
    state.healthy = false;
    const check = this.runHandshakeCycle([state], true)
      .then(() => new Scorer(this.config).recalculate(this.store))
      .catch(err => this.logger.error(`Identity refresh failed: ${err.message}`))
      .finally(() => {
        this.checks.delete(state);
        const current = () => !this.stopped && state.rechecking && this.store.getByUrl(state.endpoint.url) === state;
        if (!current()) return;
        const timer = setTimeout(() => {
          this.retryChecks.delete(state);
          if (current()) this.recheck(state, Math.min(30000, delay * 2));
        }, delay);
        this.retryChecks.set(state, timer.unref());
      });
    this.checks.set(state, check);
  }

  private async runHandshakeCycle(endpoints = this.store.getAll(), urgent = false): Promise<void> {
    if (endpoints.length === 0) {
      this.logger.info("Handshake cycle: no endpoints");
      return;
    }

    const results = await Promise.all(
      endpoints.map(async (state) => {
        try {
          const pending = this.checks.get(state);
          if (!urgent && pending) await pending;
          const previous = state.lastHandshake;
          const result = await handshakeEndpoint(
            state.endpoint.url,
            this.config.probe.handshakeTimeoutMs,
            () => this.store.validatorLimits.control(state.endpoint.url),
            this.config.l2psSubnets
          );
          if (this.store.getByUrl(state.endpoint.url) === state) {
            if (!urgent && (this.checks.has(state) || previous !== state.lastHandshake)) return { success: false };
            const conflicts = this.store.affinity.conflicts;
            this.store.recordHandshake(state.endpoint.url, result);
            if (this.store.affinity.conflicts !== conflicts) {
              this.logger.error(`Conflicting node identity from ${state.endpoint.name}`);
            }
          }
          return { url: state.endpoint.url, success: result.success };
        } catch (err: any) {
          this.logger.error(`Handshake failed for ${state.endpoint.url}: ${err.message}`);
          return { url: state.endpoint.url, success: false };
        }
      })
    );

    const successes = results.filter(r => r.success).length;
    const failures = results.length - successes;
    this.logger.info(
      `Handshake cycle: ${results.length} probed, ${successes} success, ${failures} failure`
    );
  }
}
