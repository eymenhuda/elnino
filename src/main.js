//#region Errors
window.onerror = function (message, source, line, column, error) {
  let msg = message;

  if (error && error.stack) {
    msg += `\n${error.stack}`;
  } else {
    msg += `\n@${source}:${line}:${column}`;
  }

  logger.error(msg);
  return true;
};

window.onunhandledrejection = function (event) {
  const err = event.reason;

  let msg = err && err.message ? err.message : String(err);

  if (err && err.stack) {
    msg += `\n${err.stack}`;
  }

  logger.error(msg);
};
//#endregion

//#region Loader
const LOAD_TIMEOUT_MS = 15000;
const CACHE_TAG = String(Date.now());

// Base URL for the rest of the src/ chain. Derived from where main.js itself
// was loaded from, so if index.html fell back to the GitHub Pages copy of
// main.js, its dependencies are pulled from the same origin rather than from
// the (possibly broken) host the page is served on.
const CHAIN_BASE = (function () {
  const self = document.currentScript && document.currentScript.src;
  // Strip the trailing "src/main.js" (and any query string) to get the root
  // that contains the src/ directory.
  const m = self && self.match(/^(.*\/)src\/main\.js(?:\?.*)?$/);
  return m ? m[1] : '';
})();

function load_script(src) {
  if (CHAIN_BASE && src.indexOf('://') === -1) {
    src = CHAIN_BASE + src;
  }
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timeout loading script: ${src}`));
    }, LOAD_TIMEOUT_MS);

    function cleanup() {
      clearTimeout(timer);
      script.onload = null;
      script.onerror = null;
      script.remove();
    }

    script.src = src.includes('?') ? src : `${src}?v=${CACHE_TAG}`;
    script.onload = () => {
      cleanup();
      resolve();
    };
    script.onerror = () => {
      cleanup();
      reject(new Error(`Failed to load script: ${src}`));
    };

    document.head.appendChild(script);
  });
}
//#endregion

//#region Bootstrap
async function main() {
  await load_script('src/core.js');
  logger.init();

  logger.info(`=== Attempt ${read_retry_count() + 1}/${AUTO_RETRY_MAX + 1} ===`);

  // Diagnostic: ?simfail=1 shows one fake transient failure so the automatic
  // reload/retry path can be verified without waiting for a real
  // P12FD_ENTRY_MISS. ?simfail=always repeats it to test the retry limit.
  const simParams = new URLSearchParams(window.location.search || '');
  const simMode = simParams.get('simfail');
  if (simMode && (simMode === 'always' || (simMode === '1' && read_retry_count() === 0))) {
    const simVerdict = 'P12FD_ENTRY_MISS|SIMULATED_TEST';
    logger.error(`verdict: ${simVerdict}`);
    schedule_auto_retry(simVerdict);
    return;
  }

  version.init();

  await load_script('src/firmware/supported.js');

  if (version.console !== 5) throw new Error(`Unsupported console ${version.console}`);

  // Autodetect firmware, show it under the brand, and gate on the supported list.
  const fw_supported =
    typeof SUPPORTED_FIRMWARES !== 'undefined' && SUPPORTED_FIRMWARES.indexOf(FW_VERSION) !== -1;
  show_firmware(FW_VERSION, fw_supported);

  if (!fw_supported) {
    const list =
      typeof SUPPORTED_FIRMWARES !== 'undefined' ? SUPPORTED_FIRMWARES.join(', ') : '(none)';
    logger.info(`Firmware ${FW_VERSION} is not supported by ElNino.`);
    logger.info(`Supported firmwares: ${list}.`);
    set_status('Unsupported firmware');
    return;
  }

  logger.info(`Detected PS5 firmware ${FW_VERSION} - supported.`);

  await load_script(`src/firmware/offsets/${FW_VERSION}.js`);
  if (typeof OFFSETS === 'undefined' || OFFSETS.firmware !== FW_VERSION) {
    throw new Error(`Offsets do not match firmware ${FW_VERSION}`);
  }
  if (OFFSETS.calibrated === false) {
    logger.info(`offsets: placeholder values for ${FW_VERSION}`);
  }
  await load_script(`src/firmware/calibration/${FW_VERSION}.js`);
  if (typeof GEOMETRY === 'undefined' || GEOMETRY.firmware !== FW_VERSION) {
    throw new Error(`Calibration does not match firmware ${FW_VERSION}`);
  }
  if (!GEOMETRY.calibrated) {
    logger.info(`geometry: placeholder values for ${FW_VERSION}`);
  }
  await load_script('src/firmware/impl.js');
  await load_script('src/webkit/arw.js');
  const bootScript = /(?:\?|&)(?:full|debug|slow)=1\b/.test(window.location.search)
 ? 'src/native/boot.original.js'
 : 'src/native/boot.fast.js';
 await load_script(bootScript);
  await load_script('src/native/rop.js');
  await load_script('src/native/call.js');
  await load_script('src/native/arena.js');
  await load_script('src/userland.js');
  await load_script('src/webkit/fontranges-entry.js');

  const result = await fontranges_main();

  if (!result.ok) {
    logger.error(`verdict: ${result.verdict}`);
    schedule_auto_retry(result.verdict);
    return;
  }

  clear_retry_count();
  show_success();
  logger.info(`pid = ${result.verdict}`);

  // Chain is done and elfldr is up on 127.0.0.1:9021. Auto-load the Payload
  // Manager the same way the working button does: a TOP-LEVEL NAVIGATION to
  // elfldr's ?uri endpoint (NOT XHR -- a navigation to http://127.0.0.1 is not
  // mixed-content-blocked, so this works from https/GitHub too). elfldr
  // downloads + spawns pldmgr itself. We wait a moment so elfldr has bound 9021.
  try {
    const params = new URLSearchParams(window.location.search || '');
    const probeFetch = (url, timeoutMs) => new Promise((resolve, reject) => {
      let settled = false;
      let controller = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => {
        try { if (controller) controller.abort(); } catch (ignore) {}
        finish(reject, new Error('probe-timeout'));
      }, timeoutMs);
      try {
        if (typeof fetch !== 'function') { finish(reject, new Error('fetch-unavailable')); return; }
        const init = { mode: 'no-cors', cache: 'no-store' };
        if (typeof AbortController === 'function') {
          controller = new AbortController();
          init.signal = controller.signal;
        }
        fetch(url, init).then((response) => finish(resolve, response), (error) => finish(reject, error));
      } catch (e) {
        finish(reject, e);
      }
    });
    const waitForElfldr = async (timeoutMs) => {
      const started = Date.now();
      let attempts = 0;
      let lastErr = '';
      while (Date.now() - started < timeoutMs) {
        attempts++;
        try {
          await probeFetch('http://127.0.0.1:9021/?probe=' + attempts, 400);
          return { ok: true, ms: Math.round(Date.now() - started), attempts, lastErr };
        } catch (e) {
          lastErr = `${(e && e.name) || 'Error'}:${(e && e.message) || e}`;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return { ok: false, ms: Math.round(Date.now() - started), attempts, lastErr };
    };
    if (params.get('probe9021') === '1') {
      logger.info('probe9021: elfldr 127.0.0.1:9021 yoklaniyor...');
      const probe = await waitForElfldr(3000);
      logger.info(`probe9021: ok=${probe.ok} ms=${probe.ms} attempts=${probe.attempts} err=${probe.lastErr}`);
      if (params.get('nopld') === '1') return;
    }
    // Diagnostic switches: ?nopld=1 skips the auto pldmgr navigation (tests the
    // jailbreak's stability on its own); ?plddelay=<ms> changes the fixed wait;
    // ?readypoll=1 probes elfldr on 9021 and hands off as soon as it responds.
    if (params.get('nopld') === '1' || params.get('noautoload') === '1') {
      logger.info('pldmgr autoload skipped (?nopld=1) - console stays on this page.');
      return;
    }
    const pmDelayMatch = /(?:\?|&)plddelay=(\d+)\b/.exec(window.location.search);
    // NOTE: must be an UNCOMPRESSED host. GitHub Pages (and many CDNs) gzip
    // this .elf (Content-Encoding: gzip), which elfldr's sceHttp fetch cannot
    // handle -- it mallocs Content-Length (the COMPRESSED size) and reads gzip
    // bytes, so the ELF is corrupt/truncated. raw.githubusercontent.com serves
    // it raw: application/octet-stream, real Content-Length, no gzip, 200 direct
    // (no redirect). Change the owner/repo/branch here if you fork or rename.
    let pmUrl = 'https://raw.githubusercontent.com/eymenhuda/elnino/main/payloads/pldmgr_v0.6.6.elf';
    try {
      // Local/LAN test server: fetch the ELF from the same origin (fast, no
      // internet roundtrip, and not gzipped like GitHub Pages).
      if (/^https?:$/.test(location.protocol) &&
          /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname)) {
        pmUrl = location.origin + '/payloads/pldmgr_v0.6.6.elf';
      }
    } catch (e) {}
    const dest = 'http://127.0.0.1:9021/?uri=' + encodeURIComponent(pmUrl);
    logger.info('');
    logger.info('=== Jailbreak complete - loading PS5 Payload Manager v0.6.6 now--- ===');
    logger.info(`via elfldr: ${dest}`);
    const go = () => { try { window.location.href = dest; } catch (e) {} };
    // On plain HTTP pages (LAN test server / installed autoloader page) poll
    // elfldr and hand off as soon as it answers. HTTPS pages skip the probe
    // because mixed-content rules block fetch() to http://127.0.0.1.
    const readyQuery = params.get('readypoll');
    const useReadyPoll = readyQuery === '1' ||
      (readyQuery !== '0' && location.protocol === 'http:' && !pmDelayMatch);
    if (useReadyPoll) {
      logger.info('readypoll: elfldr hazir olana kadar yoklaniyor...');
      const ready = await waitForElfldr(5000);
      logger.info(`readypoll: ok=${ready.ok} ms=${ready.ms} attempts=${ready.attempts} err=${ready.lastErr}`);
      go();
      return;
    }
    if (pmDelayMatch) {
      // Explicit fixed delay override (?plddelay=<ms>).
      setTimeout(go, Math.max(0, Math.min(60000, Number(pmDelayMatch[1]))));
    } else {
      // elfldr needs a moment after the chain returns to bind 127.0.0.1:9021.
      // Wait 500 ms by default (override with ?plddelay=<ms> for tuning);
      // ?readypoll=1 uses fetch probing instead.
      setTimeout(go, 500);
    }
  } catch (e) {
    logger.error(`pldmgr autoload: ${(e && e.message) || e}`);
  }
}

//#endregion

//#region Firmware UI
// Shows the autodetected firmware under the brand line and colours it by support.
function show_firmware(fw, supported) {
  try {
    const el = document.getElementById('fw-detect');
    if (!el) return;
    el.textContent = `PS5 firmware ${fw} - ${supported ? 'supported' : 'not supported'}`;
    el.classList.remove('fw-ok', 'fw-bad');
    el.classList.add(supported ? 'fw-ok' : 'fw-bad');
    el.hidden = false;
  } catch (ignore) {}
}

// Updates the console status pill (e.g. "Ready" -> "Unsupported firmware").
function set_status(text) {
  try {
    const t = document.getElementById('status-text');
    if (t) t.textContent = text;
  } catch (ignore) {}
}

// Shown once when the chain succeeds: a success banner at the bottom (the green
// twin of the red restart banner) telling the user the jailbreak is done.
function show_success() {
  try {
    const el = document.getElementById('success-banner');
    if (el) {
      el.innerHTML =
        'Jailbreak complete! ElNino rode the wave all the way in - your PS5 is yours now. Go have some fun.';
      el.hidden = false;
    }
    set_status('Jailbroken');
  } catch (ignore) {}
}
//#endregion

//#region Auto-retry
// Testers report that transient P12FD / stage failures clear on a second
// attempt without rebooting. Reload the page automatically (up to twice) so
// users get that second chance without manually hitting reload.
const AUTO_RETRY_KEY = 'elnino_auto_retry_count';
const AUTO_RETRY_MAX = 2;
function read_retry_count() {
  try {
    const v = Number(window.sessionStorage.getItem(AUTO_RETRY_KEY) || '0');
    if (Number.isFinite(v) && v >= 0) return v;
  } catch (ignore) {}
  try {
    const v = Number(window.name || '0');
    if (Number.isFinite(v) && v >= 0) return v;
  } catch (ignore) {}
  return 0;
}
function write_retry_count(n) {
  try { window.sessionStorage.setItem(AUTO_RETRY_KEY, String(n)); } catch (ignore) {}
  try { window.name = String(n); } catch (ignore) {}
}
function clear_retry_count() {
  try { window.sessionStorage.removeItem(AUTO_RETRY_KEY); } catch (ignore) {}
  try { window.name = ''; } catch (ignore) {}
}
function schedule_auto_retry(verdict) {
  const text = String(verdict || '');
  if (!/^(?:P12FD_|P12V|P12VB|STAGE_STOP)/.test(text)) return;
  const done = read_retry_count();
  const failedAttempt = done + 1;
  if (done >= AUTO_RETRY_MAX) {
    clear_retry_count();
    logger.info(`Auto-retry limit reached (attempt ${failedAttempt}/${AUTO_RETRY_MAX + 1}) - restart PS5 and try again.`);
    return;
  }
  write_retry_count(done + 1);
  logger.info(`=== Retrying automatically (attempt ${failedAttempt}/${AUTO_RETRY_MAX + 1}) without rebooting ===`);
  set_status(`Retrying (${failedAttempt}/${AUTO_RETRY_MAX + 1})...`);
  setTimeout(() => {
    try { window.location.reload(); } catch (ignore) {
      try { window.location.href = window.location.href; } catch (ignore2) {}
    }
  }, 1200);
}
//#endregion
main().catch((error) => logger.error((error && error.stack) || error));