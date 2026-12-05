import { waitForConnectionOperation } from '../../../../src/channels/qq/connection-operation.mjs';
import { extractConnectionEvidence } from '../../../../src/channels/shared/connection-error.mjs';

const DEFAULT_RETRY_DELAYS_MS = Object.freeze([250, 1_000, 3_000, 5_000, 10_000, 30_000]);
const RECONCILE_TIMEOUT_MS = 90_000;

function retryDelays(value) {
  if (!Array.isArray(value) || value.length === 0) return [...DEFAULT_RETRY_DELAYS_MS];
  const valid = value.filter((delay) => Number.isFinite(delay) && delay >= 0);
  return valid.length > 0 ? valid : [...DEFAULT_RETRY_DELAYS_MS];
}

export class ConnectionSupervisor {
  #controller;
  #harness;
  #logger;
  #retryDelays;
  #healthyIntervalMs;
  #reconcileTimeoutMs;
  #setTimeout;
  #clearTimeout;
  #timer = null;
  #running = null;
  #shutdown = new AbortController();
  #retryIndex = 0;
  #closed = false;
  #started = false;
  #ready;
  #resolveReady;

  constructor({
    controller,
    harness,
    logger = console,
    retryDelaysMs,
    healthyIntervalMs = 15_000,
    reconcileTimeoutMs = RECONCILE_TIMEOUT_MS,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  }) {
    if (!controller || typeof controller.initialize !== 'function' || typeof controller.status !== 'function') {
      throw new TypeError('ConnectionSupervisor requires a controller');
    }
    if (!harness || typeof harness.ensureRunning !== 'function') {
      throw new TypeError('ConnectionSupervisor requires a Harness client');
    }
    this.#controller = controller;
    this.#harness = harness;
    this.#logger = logger;
    this.#retryDelays = retryDelays(retryDelaysMs);
    this.#healthyIntervalMs = Number.isFinite(healthyIntervalMs) && healthyIntervalMs >= 0
      ? healthyIntervalMs : 15_000;
    this.#reconcileTimeoutMs = reconcileTimeoutMs;
    this.#setTimeout = setTimeoutImpl;
    this.#clearTimeout = clearTimeoutImpl;
    this.#ready = new Promise((resolve) => {
      this.#resolveReady = resolve;
    });
  }

  get ready() {
    return this.#ready;
  }

  start() {
    if (this.#started || this.#closed) return this;
    this.#started = true;
    this.#schedule(0);
    return this;
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer !== null) this.#clearTimeout(this.#timer);
    this.#timer = null;
    this.#shutdown.abort();
    await this.#running?.catch(() => undefined);
    this.#resolveReady?.(null);
    this.#resolveReady = null;
  }

  #schedule(delayMs) {
    if (this.#closed) return;
    this.#timer = this.#setTimeout(() => {
      this.#timer = null;
      void this.#run();
    }, delayMs);
    this.#timer?.unref?.();
  }

  async #run() {
    if (this.#closed || this.#running) return;
    const operation = this.#reconcile();
    this.#running = operation;
    try {
      await operation;
    } finally {
      if (this.#running === operation) this.#running = null;
    }
  }

  async #reconcile() {
    let timer;
    try {
      const deadline = new AbortController();
      const signal = AbortSignal.any([deadline.signal, this.#shutdown.signal]);
      const { configured } = this.#controller.status().totals;
      // Initialization visits bots serially. Give each slot a full budget.
      const timeoutMs = this.#reconcileTimeoutMs * Math.max(1, configured);
      const timeout = Object.assign(new Error('QQ reconciliation timed out'), { code: 'reconcile-timeout' });
      timer = this.#setTimeout(() => deadline.abort(timeout), timeoutMs);
      timer?.unref?.();
      const status = await waitForConnectionOperation(async () => {
        await this.#harness.ensureRunning({ signal });
        signal.throwIfAborted();
        return this.#controller.initialize({ signal });
      }, signal);
      signal.throwIfAborted();
      this.#resolveReady?.(status);
      this.#resolveReady = null;
      const { configured: currentConfigured, connected } = status.totals;
      if (connected < currentConfigured) {
        const delay = this.#retryDelays[Math.min(this.#retryIndex, this.#retryDelays.length - 1)];
        this.#retryIndex += 1;
        this.#logger.warn?.(`[dsh-im:qq] ${connected}/${currentConfigured} bots connected; retrying in ${delay}ms`);
        this.#schedule(delay);
        return;
      }
      this.#retryIndex = 0;
      this.#schedule(this.#healthyIntervalMs);
    } catch (error) {
      if (this.#closed) return;
      const delay = this.#retryDelays[Math.min(this.#retryIndex, this.#retryDelays.length - 1)];
      this.#retryIndex += 1;
      const phase = error?.code === 'reconcile-timeout' ? 'reconcile-timeout' : 'reconcile-failed';
      this.#logger.warn?.(`[dsh-im:qq] ${phase}; retrying in ${delay}ms`, extractConnectionEvidence(error).details);
      this.#schedule(delay);
    } finally {
      if (timer !== undefined) this.#clearTimeout(timer);
    }
  }
}

export function createConnectionSupervisor(options) {
  return new ConnectionSupervisor(options);
}
