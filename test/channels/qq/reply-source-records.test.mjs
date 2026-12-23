import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { QqConfigStore, deriveQqBotIdentity } from '../../../src/channels/qq/config-store.mjs';
import { QqController } from '../../../src/channels/qq/qq-controller.mjs';
import { QqRuntime } from '../../../src/channels/qq/qq-runtime.mjs';

const MINUTE = 60_000;

class PlatformBot extends EventEmitter {
  sent = [];
  constructor(nativeId) {
    super();
    this.api = { get: async () => ({ id: nativeId, bot: true }), getToken: async () => 'test-token' };
    this.apiClient = { request: async (_token, _method, _path, body) => {
      this.sent.push(body);
      return { id: 'native-reply-id', timestamp: Date.now() };
    } };
  }
  use() {}
  stop() {}
  async start(signal) {
    queueMicrotask(() => this.emit('ready', {}));
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  }
  async deliver(message) {
    await Promise.all(this.listeners('message').map(listener => listener({}, message)));
  }
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-qq-records-'));
  const store = await new QqConfigStore(join(directory, 'config.json')).load();
  const identity = deriveQqBotIdentity('12345678');
  const config = { ...identity, appId: '12345678', ownerUserOpenid: 'owner', consumerMode: 'external-consumer' };
  await store.save(config);
  const bots = [];
  let nativeId = 'native-bot-id';
  const controller = new QqController({
    configStore: store,
    credentials: { resolve: async () => ({ value: 'test-secret' }), set: async () => {}, unset: async () => {} },
    qrAuth: { start() {} },
    createRuntime: async args => new QqRuntime({ ...args, state: {},
      harness: { ensureRunning: async () => {} }, typingMiddleware: () => () => {}, connectTimeoutMs: 100,
      createBot: () => { const bot = new PlatformBot(nativeId); bots.push(bot); return bot; } }),
  });
  t.after(() => controller.close());
  await controller.initialize();
  const admitted = [];
  const consume = async () => {
    const { account } = await controller.describeDeliveryAccount(identity.botId);
    const dispose = await controller.consumeInbound(identity.botId, { expectedFingerprint: account.fingerprint,
      onEvent: async event => { admitted.push(event); return { accepted: true }; } });
    return { dispose, options: { expectedFingerprint: account.fingerprint, beforeSend: () => true } };
  };
  return { controller, store, config, admitted, consume, botId: identity.botId, bots,
    bot: () => bots.at(-1),
    setNativeId(id) { nativeId = id; },
    // The periodic check runs while the SDK is still reconnecting by itself.
    async checkDuringReconnect() {
      const before = bots.length;
      bots.at(-1).emit('error', new Error('fixture network drop'));
      await controller.initialize({ signal: AbortSignal.timeout(5_000) });
      assert.equal(bots.length, before + 1, 'the check must replace the receiver');
    } };
}

function mention(messageId = 'source', overrides = {}) {
  return { kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', messageId, senderId: 'member',
    groupOpenid: 'group', content: 'hello', timestamp: new Date().toISOString(),
    replyTarget: { scope: 'group', targetId: 'group', msgId: messageId }, ...overrides };
}

test('a QQ reply still works when a periodic check replaces the receiver during a reconnect', async t => {
  const fx = await fixture(t);
  const { options } = await fx.consume();
  await fx.bot().deliver(mention());
  await fx.checkDuringReconnect();
  await fx.controller.replyChecked(fx.botId, fx.admitted[0].reply, 'after the reconnect', options);
  assert.equal(fx.bot().sent.length, 1);
  assert.equal(fx.bot().sent[0].msg_id, 'source');
});

test('the QQ reply budget counts replies sent before the receiver was replaced', async t => {
  const fx = await fixture(t);
  const { options } = await fx.consume();
  await fx.bot().deliver(mention());
  const route = fx.admitted[0].reply;
  for (let i = 0; i < 3; i++) await fx.controller.replyChecked(fx.botId, route, `before ${i}`, options);
  await fx.checkDuringReconnect();
  for (let i = 0; i < 2; i++) await fx.controller.replyChecked(fx.botId, route, `after ${i}`, options);
  await assert.rejects(() => fx.controller.replyChecked(fx.botId, route, 'sixth', options),
    { code: 'reply-limit-exceeded' });
});

test('a replaced QQ receiver keeps only source records inside the passive reply window', async t => {
  const start = Date.parse('2026-12-22T00:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const fx = await fixture(t);
  const { options } = await fx.consume();
  await fx.bot().deliver(mention('old'));
  t.mock.timers.setTime(start + 30 * MINUTE);
  await fx.bot().deliver(mention('recent'));
  t.mock.timers.setTime(start + 60 * MINUTE);
  await fx.checkDuringReconnect();
  await assert.rejects(() => fx.controller.qualifyReplyChecked(fx.botId, fx.admitted[0].reply, options),
    { code: 'source-not-found' });
  await fx.controller.qualifyReplyChecked(fx.botId, fx.admitted[1].reply, options);
  t.mock.timers.setTime(start + 90 * MINUTE);
  await assert.rejects(() => fx.controller.qualifyReplyChecked(fx.botId, fx.admitted[1].reply, options),
    { code: 'reply-window-expired' });
});

test('QQ redelivery after a receiver replacement is admitted again without resetting its reply budget', async t => {
  const fx = await fixture(t);
  const { options } = await fx.consume();
  const sent = mention();
  await fx.bot().deliver(sent);
  const route = fx.admitted[0].reply;
  for (let i = 0; i < 5; i++) await fx.controller.replyChecked(fx.botId, route, `reply ${i}`, options);
  await fx.checkDuringReconnect();
  await fx.bot().deliver({ ...sent, senderName: 'Renamed member' });
  assert.equal(fx.admitted.length, 2);
  await assert.rejects(() => fx.controller.replyChecked(fx.botId, route, 'sixth', options),
    { code: 'reply-limit-exceeded' });
});

test('a different verified QQ account never inherits source records', async t => {
  const fx = await fixture(t);
  const first = await fx.consume();
  await fx.bot().deliver(mention());
  first.dispose();
  fx.setNativeId('another-native-bot');
  await fx.controller.reconnectBot(fx.botId);
  const second = await fx.consume();
  assert.notEqual(second.options.expectedFingerprint, first.options.expectedFingerprint);
  await assert.rejects(() => fx.controller.qualifyReplyChecked(fx.botId, fx.admitted[0].reply, second.options),
    { code: 'source-not-found' });
});

test('removing a QQ Bot drops its source records before the same App is added again', async t => {
  const fx = await fixture(t);
  await fx.consume();
  await fx.bot().deliver(mention());
  await fx.controller.deleteBot(fx.botId);
  await fx.store.save(fx.config);
  await fx.controller.initialize();
  const { options } = await fx.consume();
  await assert.rejects(() => fx.controller.qualifyReplyChecked(fx.botId, fx.admitted[0].reply, options),
    { code: 'source-not-found' });
});
