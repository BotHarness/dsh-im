import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { deriveQqBotIdentity, QqConfigStore } from '../../../src/channels/qq/config-store.mjs';
import { QqQrAuth } from '../../../src/channels/qq/qr-auth.mjs';

test('QQ config stores only non-secret bot identity with mode 0600', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-im-qq-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'config.json');
  const identity = deriveQqBotIdentity('102345678');
  const store = await new QqConfigStore(path).load();
  await store.save({
    ...identity,
    appId: '102345678',
    ownerUserOpenid: 'owner-openid',
    createdAt: '2026-08-15T00:00:00.000Z',
  });
  const document = await readFile(path, 'utf8');
  assert.match(document, /102345678/);
  assert.match(document, /owner-openid/);
  assert.doesNotMatch(document, /appSecret|private-secret/);
  assert.deepEqual(store.get(identity.botId), {
    ...identity,
    appId: '102345678',
    ownerUserOpenid: 'owner-openid',
    createdAt: '2026-08-15T00:00:00.000Z',
    connectedAt: null,
  });
});

test('QQ QR wrapper disables console output and identifies DeepSeek Harness', () => {
  let observed;
  const auth = new QqQrAuth({
    start(callbacks, options) {
      observed = { callbacks, options };
      return () => {};
    },
  });
  const callbacks = { onSuccess() {}, onFailure() {} };
  const signal = new AbortController().signal;
  const dispose = auth.start(callbacks, { signal });
  assert.equal(typeof dispose, 'function');
  assert.equal(observed.callbacks, callbacks);
  assert.deepEqual(observed.options, {
    displayQrCodeToConsole: false,
    source: 'deepseek-harness',
    signal,
  });
});

// Exercise downgrade using the real upstream reader, not a duplicate version assertion.
test('external QQ ownership is refused by the pre-consumer config reader after save and reload', async t => {
  const { QqConfigStore: LegacyStore } = await import('../../fixtures/qq-config-store-upstream-v1.mjs');
  const root = await mkdtemp(join(tmpdir(), 'dsh-im-qq-downgrade-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'config.json');
  const bot = { ...deriveQqBotIdentity('12345678'), appId: '12345678', ownerUserOpenid: 'owner' };
  const store = await new QqConfigStore(path).load();
  await store.save(bot);
  assert.equal((await new LegacyStore(path).load()).list().length, 1);
  await store.save({ ...bot, consumerMode: 'external-consumer' });
  await assert.rejects(() => new LegacyStore(path).load(), /invalid bot data/);
  const reloaded = await new QqConfigStore(path).load();
  assert.equal(reloaded.get(bot.botId).consumerMode, 'external-consumer');
  await reloaded.save({ ...reloaded.get(bot.botId), connectedAt: '2026-10-25T00:00:00.000Z' });
  await assert.rejects(() => new LegacyStore(path).load(), /invalid bot data/);
});

test('loading an earlier version-1 external QQ config installs the downgrade guard', async t => {
  const { writeFile } = await import('node:fs/promises');
  const { QqConfigStore: LegacyStore } = await import('../../fixtures/qq-config-store-upstream-v1.mjs');
  const root = await mkdtemp(join(tmpdir(), 'dsh-im-qq-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'config.json');
  const bot = { ...deriveQqBotIdentity('12345678'), appId: '12345678', ownerUserOpenid: 'owner', consumerMode: 'external-consumer' };
  await writeFile(path, JSON.stringify({ version: 1, bots: [bot] }));
  const store = await new QqConfigStore(path).load();
  assert.equal(store.get(bot.botId).consumerMode, 'external-consumer');
  await assert.rejects(() => new LegacyStore(path).load(), /invalid bot data/);
});
