import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';

import { ConnectionSupervisor } from '../../../plugin-src/host/channels/qq/connection-supervisor.mjs';
import { QqController } from '../../../src/channels/qq/qq-controller.mjs';
import { QqRuntime } from '../../../src/channels/qq/qq-runtime.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function advance(t, ticks) {
  for (let i = 0; i < ticks; i++) {
    t.mock.timers.tick(1);
    await setImmediate();
  }
}

function fixture(t, { external = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hung = deferred();
  const bots = [];
  const warnings = [];
  const config = { botId: 'fixture', appId: 'fixture-app', ownerUserOpenid: 'fixture-owner',
    secretRef: 'fixture-secret', ...(external ? { consumerMode: 'external-consumer' } : {}) };
  const logger = { warn: (...args) => warnings.push(args), error() {}, info() {} };
  const harness = { ensureRunning: async () => true };
  let handshake = 'ready';
  let credential = Promise.resolve({ value: 'fixture' });
  let draining = false;
  const controller = new QqController({
    qrAuth: { start() {} },
    credentials: { resolve: () => credential, set() {}, unset() {} },
    configStore: { list: () => [config], save() {}, remove() {} },
    logger,
    createRuntime: (options) => new QqRuntime({
      ...options, harness, logger,
      state: {
        deferredEntries() { draining = true; return hung.promise; },
        putDeferred() {}, patchDeferred() {}, removeDeferred() {},
      },
      connectTimeoutMs: 8,
      drainTimeoutMs: 4,
      typingMiddleware: () => () => {},
      createBot() {
        const mode = handshake;
        const bot = new EventEmitter();
        Object.assign(bot, {
          stopped: false,
          gatewayStarts: 0,
          refreshing: false,
          use() {},
          sendText() { assert.fail('the fixture must not send QQ messages'); },
          api: { get: () => mode === 'identity-stalled' ? hung.promise : Promise.resolve({ id: 'native-id' }) },
          async start(signal) {
            bot.gatewayStarts += 1;
            if (mode === 'ready') bot.emit('ready');
            if (mode === 'reset') throw Object.assign(new Error('fixture network drop'), { code: 'ECONNRESET' });
            if (mode === 'gateway-stalled') {
              await hung.promise;
              bot.refreshing = true;
              throw new Error('fixture SDK finished prefetch after stop');
            }
            await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
          },
          stop() { bot.stopped = true; bot.refreshing = false; },
        });
        bots.push(bot);
        return bot;
      },
    }),
  });
  const supervisor = new ConnectionSupervisor({ controller, harness, logger,
    retryDelaysMs: [2], healthyIntervalMs: 3, reconcileTimeoutMs: 24 }).start();
  t.after(async () => {
    hung.resolve();
    await supervisor.close();
    await controller.close();
  });
  return {
    bots, warnings, supervisor, controller,
    get connected() { return controller.status().totals.connected; },
    setHandshake(mode) { handshake = mode; },
    stallCredential() { credential = hung.promise; },
    restoreCredential() { credential = Promise.resolve({ value: 'fixture' }); },
    release: hung.resolve,
    get draining() { return draining; },
  };
}

test('QQ reconnects after repeated drops, even if the old receiver cannot finish draining', async (t) => {
  const f = fixture(t);
  await advance(t, 1);
  assert.equal(f.connected, 1);
  assert.equal(f.draining, true);

  f.setHandshake('reset');
  f.bots[0].emit('error', new Error('fixture network drop'));
  await advance(t, 16);
  assert.ok(f.bots.length >= 3, `only ${f.bots.length} receiver started after repeated drops`);
  f.setHandshake('ready');
  await advance(t, 12);
  assert.equal(f.connected, 1);
  const recovered = f.bots.at(-1);
  recovered.emit('error', new Error('another fixture network drop'));
  await advance(t, 10);
  assert.equal(f.connected, 1);
  assert.notEqual(f.bots.at(-1), recovered);
  assert.ok(f.bots.slice(0, -1).every((bot) => bot.stopped));
  assert.equal(f.bots.at(-1).stopped, false);
  const drainWarning = f.warnings.find(([message]) => message.includes('receiver-drain-timeout'));
  assert.ok(drainWarning);
  t.diagnostic(`${drainWarning[0]} ${JSON.stringify(drainWarning[1])}`);
});

test('QQ retries when a network drop stalls the external account handshake before Gateway ready', async (t) => {
  const f = fixture(t, { external: true });
  f.setHandshake('identity-stalled');
  await advance(t, 1);
  assert.equal(f.bots.length, 1);
  assert.equal(f.connected, 0);
  f.setHandshake('ready');
  await advance(t, 24);
  assert.equal(f.connected, 1);
  assert.equal(f.bots[0].stopped, true);
  assert.equal(f.bots.length, 2);
});

test('QQ reconciliation releases a stalled transition and tries again when the dependency recovers', async (t) => {
  const f = fixture(t);
  await advance(t, 1);
  f.stallCredential();
  f.bots[0].emit('error', new Error('fixture network drop'));
  await advance(t, 5);
  f.restoreCredential();
  await advance(t, 30);
  assert.equal(f.connected, 1);
  assert.equal(f.bots.length, 2);
  const retryWarning = f.warnings.find(([message]) => message.includes('reconcile-timeout'));
  assert.ok(retryWarning);
  t.diagnostic(retryWarning[0]);
});

test('closing QQ during a stalled reconnect stops the receiver and leaves no retry loop', async (t) => {
  const f = fixture(t, { external: true });
  await advance(t, 1);
  assert.equal(f.connected, 1);
  f.setHandshake('identity-stalled');
  f.bots[0].emit('error', new Error('fixture network drop'));
  await advance(t, 4);
  assert.equal(f.bots.length, 2);

  let closed = false;
  const close = f.supervisor.close().then(() => f.controller.close()).then(() => { closed = true; });
  await advance(t, 2);
  assert.equal(closed, true, 'shutdown still waits on the stalled reconnect');
  await close;
  assert.equal(f.bots[1].stopped, true);
  f.release({ id: 'stale-native-id' });
  await advance(t, 50);
  assert.equal(f.bots[1].gatewayStarts, 0);
  assert.equal(f.bots.length, 2);
  assert.equal(f.connected, 0);
});

test('healthy QQ keeps the existing poll cadence and stops all checks on close', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const status = { totals: { configured: 1, connected: 1 } };
  let checks = 0;
  const supervisor = new ConnectionSupervisor({
    controller: { status: () => status, async initialize() { checks += 1; return status; } },
    harness: { ensureRunning: async () => true },
    healthyIntervalMs: 3,
    reconcileTimeoutMs: 9,
  }).start();
  t.after(() => supervisor.close());
  await advance(t, 12);
  assert.equal(checks, 4);
  await supervisor.close();
  await advance(t, 12);
  assert.equal(checks, 4);
  t.diagnostic('4 checks in 12 virtual ms; 0 checks after close');
});

test('closing QQ also stops a token refresher created by a late SDK handshake', async (t) => {
  const f = fixture(t, { external: true });
  f.setHandshake('gateway-stalled');
  await advance(t, 1);
  assert.equal(f.bots[0].gatewayStarts, 1);
  let closed = false;
  const close = f.supervisor.close().then(() => f.controller.close()).then(() => { closed = true; });
  await advance(t, 1);
  t.mock.timers.tick(2_010);
  await setImmediate();
  assert.equal(closed, true);
  await close;
  assert.equal(f.bots[0].stopped, true);
  f.release();
  await advance(t, 1);
  assert.equal(f.bots[0].refreshing, false);
  assert.equal(f.bots.length, 1);
});
