import type { Config } from "../types.js";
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

  constructor(
    store: EndpointStore,
    config: Config,
    logger: { info: (msg: string) => void; error: (msg: string) => void }
  ) {
    this.store = store;
    this.config = config;
    this.logger = logger;
  }

  start(): void {
    if (this.running) return;
    this.running = true;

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
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.handshakeTimer) {
      clearInterval(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  async runNow(): Promise<void> {
    await this.runPingCycle();
    await this.runHandshakeCycle();
  }

  private async runPingCycle(): Promise<void> {
    const endpoints = this.store.getAll();
    if (endpoints.length === 0) {
      this.logger.info("Ping cycle: no endpoints");
      return;
    }

    const results = await Promise.all(
      endpoints.map(async (state) => {
        try {
          const result = await pingEndpoint(
            state.endpoint.url,
            this.config.probe.pingTimeoutMs
          );
          this.store.recordPing(state.endpoint.url, result);
          return { url: state.endpoint.url, success: result.reachable };
        } catch (err: any) {
          this.logger.error(`Ping failed for ${state.endpoint.url}: ${err.message}`);
          return { url: state.endpoint.url, success: false };
        }
      })
    );

    const successes = results.filter((r) => r.success).length;
    const failures = results.length - successes;
    this.logger.info(
      `Ping cycle: ${results.length} probed, ${successes} success, ${failures} failure`
    );
  }

  private async runHandshakeCycle(): Promise<void> {
    const endpoints = this.store.getAll();
    if (endpoints.length === 0) {
      this.logger.info("Handshake cycle: no endpoints");
      return;
    }

    const results = await Promise.all(
      endpoints.map(async (state) => {
        try {
          const result = await handshakeEndpoint(
            state.endpoint.url,
            this.config.probe.handshakeTimeoutMs
          );
          this.store.recordHandshake(state.endpoint.url, result);
          return { url: state.endpoint.url, success: result.success };
        } catch (err: any) {
          this.logger.error(`Handshake failed for ${state.endpoint.url}: ${err.message}`);
          return { url: state.endpoint.url, success: false };
        }
      })
    );

    const successes = results.filter((r) => r.success).length;
    const failures = results.length - successes;
    this.logger.info(
      `Handshake cycle: ${results.length} probed, ${successes} success, ${failures} failure`
    );
  }
}
