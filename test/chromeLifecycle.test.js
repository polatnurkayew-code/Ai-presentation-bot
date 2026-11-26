'use strict';

const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('node:events');
const renderer = require('../products/presentation/renderer');

function fakeBrowser({ hangClose = false } = {}) {
  const ee = new EventEmitter();
  let killed = null;
  let closeCalls = 0;
  const proc = {
    exitCode: null,
    signalCode: null,
    kill(sig) {
      killed = sig;
      this.signalCode = sig;
    },
  };
  const browser = {
    once: ee.once.bind(ee),
    on: ee.on.bind(ee),
    emit: ee.emit.bind(ee),
    process: () => proc,
    close: async () => {
      closeCalls += 1;
      if (hangClose) return new Promise(() => {}); // ілініп қалған CDP
      proc.exitCode = 0;
    },
    _stats: () => ({ killed, closeCalls }),
  };
  return browser;
}

test('existing Chrome binary failing to launch does NOT trigger puppeteer install and frees slot', async () => {
  renderer._internals.resetState();
  let installCalled = false;
  const fakePup = {
    launch: async () => { throw new Error('Failed to launch the browser process!'); },
  };
  await assert.rejects(
    renderer.launchBrowser(fakePup, {
      _findChrome: () => ['/fake/chrome', '/fake/chrome-headless-shell'],
      _install: async () => { installCalled = true; },
    }),
    /Chrome іске қосылмады/
  );
  assert.strictEqual(installCalled, false, 'must not block trying to reinstall when binaries exist');
  assert.strictEqual(renderer._internals.getActiveCount(), 0, 'slot must be released after launch failure');
});

test('hung browser.close() times out, SIGKILLs child process, and frees concurrency slot', async () => {
  renderer._internals.resetState();
  const b = fakeBrowser({ hangClose: true });
  const fakePup = { launch: async () => b };
  const launched = await renderer.launchBrowser(fakePup, {
    _findChrome: () => ['/fake/good-chrome'],
    closeTimeoutMs: 40,
  });
  assert.strictEqual(renderer._internals.getActiveCount(), 1);
  await launched.close();
  assert.strictEqual(b._stats().killed, 'SIGKILL', 'hung Chrome process must be SIGKILLed');
  assert.strictEqual(renderer._internals.getActiveCount(), 0, 'slot must be released');
});

test('last working Chrome binary is tried first on next launch', async () => {
  renderer._internals.resetState();
  const tried = [];
  const fakePup = {
    launch: async ({ executablePath }) => {
      tried.push(executablePath);
      if (executablePath === '/fake/broken') throw new Error('missing lib');
      return fakeBrowser();
    },
  };
  const b1 = await renderer.launchBrowser(fakePup, {
    _findChrome: () => ['/fake/broken', '/fake/headless-shell'],
  });
  await b1.close();
  assert.strictEqual(renderer._internals.getLastGoodChrome(), '/fake/headless-shell');
  assert.deepStrictEqual(tried, ['/fake/broken', '/fake/headless-shell']);
});

test('concurrency limit queues extra launches and evicts idle browser immediately', async () => {
  renderer._internals.resetState();
  const prev = process.env.MAX_CHROME_BROWSERS;
  process.env.MAX_CHROME_BROWSERS = '2';
  let idleBrowser = null;
  const unreg = renderer.registerIdleReleaser(async () => {
    if (idleBrowser) {
      const tmp = idleBrowser;
      idleBrowser = null;
      await tmp.close();
    }
  });
  try {
    const fakePup = { launch: async () => fakeBrowser() };
    const b1 = await renderer.launchBrowser(fakePup, { _findChrome: () => ['/fake/c'] });
    idleBrowser = b1;
    const b2 = await renderer.launchBrowser(fakePup, { _findChrome: () => ['/fake/c'] });
    assert.strictEqual(renderer._internals.getActiveCount(), 2);

    // 3-ші шақыру бос тұрған b1-ді бірден жауып, кідірмей өтуі керек
    const b3 = await renderer.launchBrowser(fakePup, { _findChrome: () => ['/fake/c'] });
    assert.strictEqual(idleBrowser, null, 'idle browser should be evicted');
    assert.strictEqual(renderer._internals.getActiveCount(), 2);

    await b2.close();
    await b3.close();
    assert.strictEqual(renderer._internals.getActiveCount(), 0);
  } finally {
    unreg();
    if (prev === undefined) delete process.env.MAX_CHROME_BROWSERS;
    else process.env.MAX_CHROME_BROWSERS = prev;
  }
});
