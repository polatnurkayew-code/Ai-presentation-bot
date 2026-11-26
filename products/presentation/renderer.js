'use strict';

const path = require('path');
const fs   = require('fs');
const os   = require('os');
const { pathToFileURL } = require('url');
const { extractTextLayer, hideText, textLeaks } = require('./textLayer');
const { fitSvgLabels } = require('./svgFit');
const { placeDecor } = require('./design/decor');

const SLIDE_W = 1920;
const SLIDE_H = 1080;

const LAUNCH_ARGS = [
  '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
  '--disable-extensions', '--disable-background-networking', '--disable-default-apps',
  '--disable-sync', '--no-first-run', '--mute-audio',
];

const CLOSE_TIMEOUT_MS = 5000;
const LAUNCH_TIMEOUT_MS = 60_000;
const PROTOCOL_TIMEOUT_MS = 180_000;

let activeBrowsers = 0;
const waitQueue = [];
const idleReleasers = new Set();
let lastGoodChrome = null;

function maxChrome() {
  return Math.max(1, parseInt(process.env.MAX_CHROME_BROWSERS || '2', 10) || 2);
}

/** Бос тұрған кэш-браузерді (мыс. imageShrink) жад/слот керек кезде бірден жабуға тіркеу. */
function registerIdleReleaser(fn) {
  if (typeof fn === 'function') idleReleasers.add(fn);
  return () => idleReleasers.delete(fn);
}

async function acquireSlot() {
  if (activeBrowsers >= maxChrome()) {
    for (const fn of [...idleReleasers]) {
      try { await fn(); } catch {}
    }
  }
  if (activeBrowsers < maxChrome()) {
    activeBrowsers += 1;
    return;
  }
  await new Promise((resolve) => waitQueue.push(resolve));
}

function releaseSlot() {
  if (waitQueue.length > 0 && activeBrowsers <= maxChrome()) {
    const next = waitQueue.shift();
    if (next) { next(); return; }
  }
  activeBrowsers = Math.max(0, activeBrowsers - 1);
}

/** Браузер жабылғанда CDP ілініп қалса — 5с кейін SIGKILL беріп, зомби процесс қалдырмайды. */
function wrapBrowserLifecycle(browser, closeTimeoutMs = CLOSE_TIMEOUT_MS) {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseSlot();
  };
  if (typeof browser.once === 'function') browser.once('disconnected', release);
  else if (typeof browser.on === 'function') browser.on('disconnected', release);

  const origClose = typeof browser.close === 'function' ? browser.close.bind(browser) : async () => {};
  browser.close = async () => {
    let timer = null;
    try {
      await Promise.race([
        Promise.resolve().then(() => origClose()).catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, closeTimeoutMs);
          if (timer.unref) timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      try {
        const proc = typeof browser.process === 'function' ? browser.process() : null;
        if (proc && proc.exitCode === null && proc.signalCode === null && typeof proc.kill === 'function') {
          proc.kill('SIGKILL');
        }
      } catch {}
      release();
    }
  };
  return browser;
}

function memTag() {
  const m = process.memoryUsage();
  return `rss=${Math.round(m.rss / 1048576)}MB heap=${Math.round(m.heapUsed / 1048576)}MB chrome=${activeBrowsers}/${maxChrome()}`;
}

function installChromeAsync(cwd) {
  return new Promise((resolve, reject) => {
    const { spawn } = require('child_process');
    const child = spawn('npx', ['--yes', 'puppeteer', 'browsers', 'install', 'chrome'], {
      cwd, stdio: 'pipe',
    });
    let errTail = '';
    if (child.stderr) child.stderr.on('data', (c) => { errTail = (errTail + c).slice(-300); });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('install timeout'));
    }, 180_000);
    if (timer.unref) timer.unref();
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`exit ${code}${errTail ? ': ' + errTail.trim().split('\n')[0] : ''}`));
    });
  });
}

/** Chrome-ды табу: env → puppeteer өз жолы → екі кэш папкасы (жоба/.cache және ~/.cache) → жүйелік Chromium. */
function findChrome(puppeteer) {
  const out = [];
  if (lastGoodChrome) out.push(lastGoodChrome);
  if (process.env.PUPPETEER_EXECUTABLE_PATH) out.push(process.env.PUPPETEER_EXECUTABLE_PATH);
  try { out.push(puppeteer.executablePath()); } catch {}
  const roots = [
    path.join(__dirname, '..', '..', '.cache', 'puppeteer'),
    path.join(os.homedir(), '.cache', 'puppeteer'),
    '/root/.cache/puppeteer', '/app/.cache/puppeteer',
  ];
  for (const r of roots) {
    for (const kind of ['chrome', 'chrome-headless-shell']) {
      const dir = path.join(r, kind);
      let vers = [];
      try { vers = fs.readdirSync(dir).sort().reverse(); } catch { continue; }
      for (const v of vers) {
        for (const bin of ['chrome-linux64/chrome', 'chrome-headless-shell-linux64/chrome-headless-shell']) out.push(path.join(dir, v, bin));
      }
    }
  }
  out.push('/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable');
  return [...new Set(out)].filter((p) => { try { return p && fs.statSync(p).isFile(); } catch { return false; } });
}

let installTried = false;
async function launchBrowser(puppeteer, opts = {}) {
  await acquireSlot();
  const errors = [];
  const tryLaunch = async (executablePath) => {
    try {
      const b = await puppeteer.launch({
        headless: 'new',
        executablePath,
        args: LAUNCH_ARGS,
        timeout: LAUNCH_TIMEOUT_MS,
        protocolTimeout: PROTOCOL_TIMEOUT_MS,
      });
      lastGoodChrome = executablePath;
      return wrapBrowserLifecycle(b, opts.closeTimeoutMs || CLOSE_TIMEOUT_MS);
    } catch (e) {
      errors.push(`${executablePath || 'default'}: ${String(e.message).split('\n')[0]}`);
      return null;
    }
  };
  try {
    const candidates = typeof opts._findChrome === 'function' ? opts._findChrome() : findChrome(puppeteer);
    for (const p of candidates) {
      const b = await tryLaunch(p);
      if (b) return b;
    }
    // Chrome бинарнигі дискте МҮЛДЕ табылмаса ғана жүктейміз (бар болып іске қосылмаса немесе node --test кезінде — жүктемейміз)
    const allowAutoInstall = typeof opts._install === 'function' || (!process.env.NODE_TEST_CONTEXT && process.platform === 'linux');
    if (candidates.length === 0 && !installTried && allowAutoInstall) {
      installTried = true;
      console.log('[Render] Chrome табылмады — жүктеп жатырмыз (npx puppeteer browsers install chrome)...');
      try {
        const installer = typeof opts._install === 'function' ? opts._install : () => installChromeAsync(path.join(__dirname, '..', '..'));
        await installer();
        const after = typeof opts._findChrome === 'function' ? opts._findChrome() : findChrome(puppeteer);
        for (const p of after) {
          const b = await tryLaunch(p);
          if (b) return b;
        }
      } catch (e) { errors.push('install: ' + String(e.message).split('\n')[0]); }
    }
    releaseSlot();
    const msg = 'Chrome іске қосылмады: ' + errors.join(' | ');
    console.log(`[Render] ❌ ${msg} (${memTag()})`); // info деңгейінде де көрінсін
    throw new Error(msg);
  } catch (e) {
    // tryLaunch ішінде releaseSlot шақырылмаған тосын қате болса да слот босасын
    if (!e || !String(e.message || '').startsWith('Chrome іске қосылмады:')) releaseSlot();
    throw e;
  }
}

/**
 * Дайын HTML презентацияны (html3DBuilder) ашып, әр слайдты PNG-ге түсіреді.
 * PPTX осы PNG-лерден жасалады, сондықтан PPTX мен HTML бірдей болады.
 *
 * HTML-дің өз JS-і (goTo, камера ауысулары, счётчиктер) өзгертілмейді.
 * Біз тек: терезені 1280×720 етіп қоямыз, әр слайдқа өтеміз,
 * анимация біткенше күтеміз, #stage-ті түсіреміз.
 */
async function renderHtmlToPngs(htmlPath) {
  const puppeteer = require('puppeteer');
  const pngPaths = [];
  const bgPaths = [];      // мәтінсіз фон (өңделетін PPTX үшін)
  const textLayers = [];   // әр слайдтың мәтін блоктары (орны, жолдары, стилі)
  const overflowWarnings = [];
  const bgLeaks = [];       // PPTX фонында жасырылмай қалған мәтін (болмауы керек)

  const browser = await launchBrowser(puppeteer);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slides-'));

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: SLIDE_W, height: SLIDE_H, deviceScaleFactor: 1 });
    await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load', timeout: 120000 });

    const count = await page.evaluate(() => document.querySelectorAll('.slide').length);
    if (!count) throw new Error('HTML-де слайд табылмады');

    // Дизайн-жүйенің ішкі сапа тексеруі (overflow/overlap/safe-area + авто-түзету) HTML ішінде жүреді.
    // Нәтижесін күтеміз: сонда скриншот түзетілген күйде түсіріледі.
    let designReport = [];
    try {
      designReport = (await page.evaluate(() => (window.__qaDone ? window.__qaDone : Promise.resolve([])))) || [];
    } catch (e) {
      console.warn('[Render] design QA unavailable:', e.message);
    }
    // Бейімделу жиынтығы (DESIGN_FIT): өндірісте «бос / ұсақ мәтін» өзгерісін логтан бақылау үшін бір жол
    if (designReport.length) {
      const grown = designReport.reduce((n, r) => n + ((r.blocks && r.blocks.grown) || 0), 0);
      const shrunk = designReport.reduce((n, r) => n + ((r.blocks && r.blocks.shrunk) || 0), 0);
      const mins = designReport.map((r) => r.minFont).filter((x) => x != null);
      const empty = designReport.filter((r) => r.empty != null && r.empty > 0.4).length;
      console.log(`[Design] fit: slides=${designReport.length} grown=${grown} shrunk=${shrunk} minFont=${mins.length ? Math.min(...mins) : '-'} emptyV>0.4=${empty}`);
    }
    for (const rep of designReport) {
      const hard = (rep.issues || []).filter((x) => x.hard);
      if (hard.length) {
        overflowWarnings.push('слайд ' + rep.index + ': дизайн — ' + hard.map((x) => x.type).join(', '));
        console.warn('[Render] ⚠️ слайд ' + rep.index + ' design QA: ' + hard.map((x) => x.type + '(' + x.detail + ')').join(' '));
      } else if (rep.fs < 1 || rep.dropped) {
        console.log('[Render] слайд ' + rep.index + ' авто-түзетілді: fs=' + rep.fs + (rep.dropped ? ' trimmed=' + rep.dropped : ''));
      }
    }

    // Модель салған сызбадағы жазу өз пішінінен (таблетка/шеңбер) шықса — сол жазудың қаріпі кішірейеді
    try {
      const fixed = (await page.evaluate(fitSvgLabels)) || [];
      fixed.forEach((r) => console.log('[Render] сызба ' + (r.figure + 1) + (r.error ? ' тексерілмеді: ' + r.error : ': ' + r.labels + ' жазу пішініне сыйғызылды')));
    } catch (e) {
      console.warn('[Render] svg fit unavailable:', e.message);
    }

    // Экспортқа кедергі болатын интерфейсті жасырамыз (батырмалар, нүктелер, подсказка, прогресс).
    // Бұл тек скриншотқа әсер етеді, HTML файлдың өзі өзгермейді.
    await page.addStyleTag({
      content:
        '#controls,#dots,#hint,#progress,#topbar{display:none !important}' +
        '#stage{box-shadow:none !important}' +
        // Экспортта параллакс керек емес (тінтуірдің орнына тұрақты күй)
        '.layer{transform:none !important}',
    });

    for (let i = 0; i < count; i++) {
      // HTML-дің өз механизмі: пернетақта → goTo() → камера ауысуы + кіру анимациясы.
      // Біз ештеңені күштеп өшірмейміз, тек анимацияның аяқталуын күтеміз —
      // сонда нәтиже пайдаланушы браузерде көретінмен бірдей болады.
      if (i > 0) await page.keyboard.press('ArrowRight');

      // Ауысу (1.25с) + кіру анимациялары + счётчик (1.2с) біткенше
      await page.waitForFunction(
        (idx) => {
          const slides = document.querySelectorAll('.slide');
          const s = slides[idx];
          if (!s || !s.classList.contains('is-active')) return false;
          // Ешбір слайд ауысу күйінде қалмауы керек
          return ![].some.call(slides, (el) => el.classList.contains('is-leaving') || el.classList.contains('from') || el.classList.contains('to'));
        },
        { timeout: 15000 },
        i
      );
      await new Promise((r) => setTimeout(r, 1600));

      // Шрифт пен фондық суреттің жүктелуін күтеміз
      await page.evaluate(() => document.fonts && document.fonts.ready);
      await page.evaluate(async (idx) => {
        const s = document.querySelectorAll('.slide')[idx];
        const urls = [];
        s.querySelectorAll('*').forEach((el) => {
          const bg = getComputedStyle(el).backgroundImage;
          const m = bg && bg.match(/url\(["']?(.*?)["']?\)/);
          if (m && m[1] && !m[1].startsWith('data:')) urls.push(m[1]);
        });
        await Promise.all(urls.map((u) => new Promise((res) => {
          const im = new Image();
          im.onload = im.onerror = () => res();
          im.src = u;
        })));
        await Promise.all([].map.call(s.querySelectorAll('img'), (im) => (im.decode ? im.decode().catch(() => {}) : Promise.resolve())));
      }, i);

      // Скриншот тек ағымдағы слайдты көрсетуі КЕРЕК. goTo()-дың класс тазалау
      // setTimeout-ы (1300мс) мен CSS transition ұзақтығы (var(--dur)=1250мс)
      // арасы тар — баяу ортада (Termux/Colab/CI) "leaving" слайд screenshot
      // сәтінде әлі DOM-да, opacity толық 0-ге жетпей қалуы мүмкін, сол кезде
      // ол алдыңғы слайдтың мәтіні/карточкалары ағымдағы слайдтың үстіне
      // "елес" болып қабатталып түседі (PPTX-те қабатталған мәтін ретінде
      // көрінетін баг дәл осыдан). Сондықтан CSS transition-ге сенбей, скриншот
      // алдында белсенді слайдтан басқаның бәрін СӨЗСІЗ жасырамыз.
      await page.evaluate((idx) => {
        document.querySelectorAll('.slide').forEach((el, j) => {
          if (j !== idx) {
            el.style.setProperty('display', 'none', 'important');
          } else {
            el.classList.remove('is-leaving', 'from', 'to');
            el.style.removeProperty('display');
            el.style.setProperty('opacity', '1', 'important');
            el.style.setProperty('visibility', 'visible', 'important');
            el.style.setProperty('transform', 'none', 'important');
            el.style.setProperty('filter', 'none', 'important');
          }
        });
      }, i);

      // Мағыналы әшекей: мәтінге/фотоға тимейтін бос бұрышқа (жоқ болса — алынады)
      await page.evaluate(placeDecor, i).catch(() => []);

      // ТЕКСЕРУ: мәтін блогы стейдж шегінен шықпағанын өлшейміз (бұзылған слайд үнсіз PPTX-ке кетпесін)
      const fit = await page.evaluate((idx) => {
        const st = document.getElementById('stage');
        const s = document.querySelectorAll('.slide')[idx];
        const fig = s.querySelector('.figure img');
        if (fig && !(fig.complete && fig.naturalWidth > 0)) return { ok: false, top: 0, bottom: 0, figure: true };
        const bl = s.querySelector('.block');
        if (!bl) return { ok: true };
        const k = parseFloat(getComputedStyle(st).getPropertyValue('--fit')) || 1;
        const sr = st.getBoundingClientRect();
        const br = bl.getBoundingClientRect();
        const top = (br.top - sr.top) / k;
        const bottom = (br.bottom - sr.top) / k;
        const right = (br.right - sr.left) / k;
        return { ok: top >= 0 && bottom <= 1080 && right <= 1920, top: Math.round(top), bottom: Math.round(bottom) };
      }, i);
      const alreadyFlagged = overflowWarnings.some((w) => w.indexOf('слайд ' + (i + 1) + ':') === 0);
      if (!fit.ok && !alreadyFlagged) {
        overflowWarnings.push(fit.figure ? ('слайд ' + (i + 1) + ': SVG фигура жүктелмеді') : ('слайд ' + (i + 1) + ': ' + fit.top + '..' + fit.bottom + ' / 1080'));
        console.warn('[Render] ⚠️ слайд ' + (i + 1) + ' стейджден асады (' + fit.top + '..' + fit.bottom + ')');
      }

      const stage = await page.$('#stage');
      const outPath = path.join(tmpDir, 'slide-' + String(i + 1).padStart(3, '0') + '.png');
      await stage.screenshot({ path: outPath, type: 'png' });
      pngPaths.push(outPath);

      // Өңделетін PPTX: мәтінді өлшеп аламыз да, мәтінсіз фонды бөлек түсіреміз.
      // Сәтсіз болса — бұл слайд PPTX-те толық сурет болып қалады (ешқашан құламаймыз).
      let layer = null; let bgPath = null;
      try {
        layer = await page.evaluate(extractTextLayer, i);
        await page.evaluate(hideText, true);
        // фон суретінде мәтін қалмауы керек (әйтпесе PPTX-те сөз екі рет шығады)
        const leaks = await page.evaluate(textLeaks, i).catch(() => []);
        if (leaks.length) {
          bgLeaks.push({ slide: i + 1, leaks });
          console.warn('[Render] ⚠️ слайд ' + (i + 1) + ' фонында мәтін қалды: ' + leaks.slice(0, 3).join(' | '));
        }
        bgPath = path.join(tmpDir, 'bg-' + String(i + 1).padStart(3, '0') + '.png');
        await stage.screenshot({ path: bgPath, type: 'png' });
      } catch (e) {
        console.warn('[Render] слайд ' + (i + 1) + ' мәтін қабаты алынбады: ' + e.message);
        layer = null; bgPath = null;
      } finally {
        await page.evaluate(hideText, false).catch(() => {});
      }
      textLayers.push(layer);
      bgPaths.push(bgPath);
    }
  } catch (err) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    throw err;
  } finally {
    await browser.close();
  }

  return { pngPaths, bgPaths, textLayers, tmpDir, overflowWarnings, bgLeaks };
}

module.exports = {
  renderHtmlToPngs,
  launchBrowser,
  registerIdleReleaser,
  _internals: {
    getActiveCount: () => activeBrowsers,
    getLastGoodChrome: () => lastGoodChrome,
    resetState: () => { lastGoodChrome = null; installTried = false; },
  },
};
