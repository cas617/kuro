/*
 * Kuro Standalone Rescue Console (Zero Dependencies)
 * Loads synchronously in <head> before Vite/React/Dexie/CSS.
 * Survives React crashes, broken ES modules, failed CSS, or IndexedDB failures.
 * Trigger: Long-press any Kuro / CA logo (650ms), or Ctrl+Shift+K, or window.__kuroConsole.open().
 */
(function () {
  'use strict';
  if (window.__kuroConsole && window.__kuroConsole.__installed) {
    return;
  }

  var MAX_LOGS = 400;
  var LONG_PRESS_MS = 650;
  var MOVE_CANCEL_PX = 14;
  var logs = [];
  var seq = 0;
  var isOpen = false;
  var activeFilter = 'all';
  var searchText = '';
  var hasFatalCrash = false;
  var hostEl = null;
  var shadow = null;
  var rescueBadgeEl = null;
  var panelEl = null;
  var listEl = null;
  var countsEl = null;
  var sysPanelEl = null;
  var sysVisible = false;

  var origConsole = {
    log: console.log ? console.log.bind(console) : function () {},
    info: console.info ? console.info.bind(console) : function () {},
    warn: console.warn ? console.warn.bind(console) : function () {},
    error: console.error ? console.error.bind(console) : function () {},
    debug: console.debug ? console.debug.bind(console) : function () {},
  };

  function redact(str) {
    if (typeof str !== 'string') return '';
    return str
      .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
      .replace(/("(?:password|token|bearerToken|syncKey|secret|authorization)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"')
      .replace(/([?&](?:token|key|password|secret)=)[^&\s]+/gi, '$1[REDACTED]');
  }

  function safeStringify(value) {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'string') return redact(value);
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
      return String(value);
    }
    if (value instanceof Error) {
      var errText = (value.name || 'Error') + ': ' + (value.message || '');
      if (value.stack) {
        errText += '\n' + value.stack;
      }
      return redact(errText);
    }
    try {
      var seen = [];
      var json = JSON.stringify(
        value,
        function (k, v) {
          if (/^(password|token|bearerToken|syncKey|authorization|secret)$/i.test(k)) {
            return '[REDACTED]';
          }
          if (typeof v === 'object' && v !== null) {
            if (seen.indexOf(v) !== -1) return '[Circular]';
            seen.push(v);
          }
          return v;
        },
        2
      );
      return redact(json || String(value));
    } catch (_e) {
      try {
        return redact(String(value));
      } catch (_e2) {
        return '[Unserializable]';
      }
    }
  }

  function formatTime(ts) {
    var d = new Date(ts);
    function p2(n) {
      return n < 10 ? '0' + n : String(n);
    }
    function p3(n) {
      return n < 10 ? '00' + n : n < 100 ? '0' + n : String(n);
    }
    return p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()) + '.' + p3(d.getMilliseconds());
  }

  function addLog(level, message, detail) {
    seq += 1;
    var entry = {
      id: seq,
      ts: Date.now(),
      level: level,
      message: redact(String(message || '')),
      detail: detail ? redact(String(detail)) : '',
    };
    logs.push(entry);
    if (logs.length > MAX_LOGS) {
      logs.splice(0, logs.length - MAX_LOGS);
    }
    if (isOpen) {
      renderLogs();
    }
  }

  // 1. Intercept console.*
  ['log', 'info', 'warn', 'error', 'debug'].forEach(function (method) {
    var mappedLevel = method === 'debug' || method === 'log' ? 'info' : method;
    console[method] = function () {
      var args = Array.prototype.slice.call(arguments);
      try {
        var text = args.map(safeStringify).join(' ');
        addLog(mappedLevel, text, '');
      } catch (_e) {
        // Never break caller console calls
      }
      return origConsole[method].apply(console, args);
    };
  });

  // 2. Intercept global JS errors & resource load failures (capture phase)
  window.addEventListener(
    'error',
    function (event) {
      if (event && event.target && event.target !== window) {
        var target = event.target;
        var tag = target.tagName || 'RESOURCE';
        var src = target.src || target.href || '';
        addLog('error', '[ResourceError] <' + tag + '> failed to load: ' + src, '');
        if (tag === 'SCRIPT' || tag === 'LINK') {
          markFatalCrash();
        }
        return;
      }
      var msg = (event && event.message) || 'Uncaught Error';
      var loc =
        event && event.filename
          ? event.filename + ':' + event.lineno + ':' + event.colno
          : '';
      var stack = event && event.error && event.error.stack ? event.error.stack : '';
      addLog('error', '[UncaughtError] ' + msg, (loc ? loc + '\n' : '') + stack);
      markFatalCrash();
    },
    true
  );

  // 3. Intercept unhandled Promise rejections
  window.addEventListener('unhandledrejection', function (event) {
    var reason = event ? event.reason : 'Unknown rejection';
    addLog('error', '[UnhandledRejection] ' + safeStringify(reason), '');
    markFatalCrash();
  });

  // 4. Intercept fetch for network diagnostics (with secret redaction)
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      var started = Date.now();
      var method = (init && init.method) || (input && typeof input === 'object' && input.method) || 'GET';
      var url = typeof input === 'string' ? input : (input && input.url) || String(input);
      return origFetch(input, init).then(
        function (response) {
          var ms = Date.now() - started;
          var level = response.status >= 400 ? 'error' : 'net';
          addLog(level, '[HTTP ' + response.status + '] ' + method.toUpperCase() + ' ' + url + ' (' + ms + 'ms)', '');
          return response;
        },
        function (err) {
          var ms = Date.now() - started;
          addLog('error', '[HTTP FAIL] ' + method.toUpperCase() + ' ' + url + ' (' + ms + 'ms)', safeStringify(err));
          throw err;
        }
      );
    };
  }

  function markFatalCrash() {
    hasFatalCrash = true;
    ensureMount();
    if (rescueBadgeEl) {
      rescueBadgeEl.style.display = 'flex';
    }
  }

  // Watchdog: if #root stays completely empty after 4.5s (e.g. broken main bundle), reveal rescue badge
  setTimeout(function () {
    try {
      var root = document.getElementById('root');
      if (!root || root.childNodes.length === 0) {
        addLog('warn', '[BootWatchdog] #root appears empty after 4.5s — rescue badge enabled.', '');
        markFatalCrash();
      }
    } catch (_e) {
      // ignore
    }
  }, 4500);

  // 5. Shadow DOM UI (100% isolated from React & Tailwind)
  function ensureMount() {
    if (hostEl && hostEl.isConnected) return;
    var parent = document.documentElement || document.body;
    if (!parent) return;

    if (!document.getElementById('kuro-logo-press-guard')) {
      var guardStyle = document.createElement('style');
      guardStyle.id = 'kuro-logo-press-guard';
      guardStyle.textContent =
        '[data-kuro-logo],img[src*="kuro-mark.svg"],img[src*="ca-logo.svg"]{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none;touch-action:manipulation;}';
      (document.head || parent).appendChild(guardStyle);
    }

    hostEl = document.createElement('div');
    hostEl.id = 'kuro-rescue-console-host';
    hostEl.setAttribute('data-kuro-rescue', 'true');
    hostEl.style.cssText =
      'position:fixed;inset:0;pointer-events:none;z-index:2147483647;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;';

    shadow = hostEl.attachShadow({ mode: 'open' });

    var style = document.createElement('style');
    style.textContent = [
      ':host { all: initial; }',
      '* { box-sizing: border-box; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Noto Sans TC", monospace; }',
      '.rescue-badge { position: fixed; right: 14px; top: max(14px, env(safe-area-inset-top)); pointer-events: auto; display: none; align-items: center; gap: 6px; padding: 6px 10px; border-radius: 9999px; background: #09090b; color: #fafafa; border: 1px solid #ef4444; box-shadow: 0 8px 24px rgba(0,0,0,0.45); font-size: 11px; font-weight: 700; cursor: pointer; user-select: none; -webkit-user-select: none; }',
      '.rescue-dot { width: 8px; height: 8px; border-radius: 9999px; background: #ef4444; }',
      '.overlay { position: fixed; inset: 0; pointer-events: auto; display: none; flex-direction: column; background: rgba(9,9,11,0.96); color: #fafafa; padding-top: env(safe-area-inset-top); padding-bottom: env(safe-area-inset-bottom); }',
      '.overlay.open { display: flex; }',
      '.header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; border-bottom: 1px solid #27272a; background: #111113; flex-shrink: 0; }',
      '.title-wrap { display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 700; letter-spacing: 0.02em; }',
      '.k-chip { width: 22px; height: 22px; border-radius: 6px; background: #fafafa; color: #09090b; display: inline-flex; align-items: center; justify-content: center; font-weight: 900; font-size: 12px; }',
      '.actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }',
      '.btn { border: 1px solid #3f3f46; background: #18181b; color: #fafafa; border-radius: 8px; padding: 6px 10px; font-size: 11px; font-weight: 600; cursor: pointer; min-height: 32px; }',
      '.btn:active { opacity: 0.75; }',
      '.btn-danger { border-color: #ef4444; color: #f87171; }',
      '.toolbar { display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-bottom: 1px solid #27272a; flex-wrap: wrap; flex-shrink: 0; }',
      '.tab { border: 1px solid #27272a; background: transparent; color: #a1a1aa; border-radius: 9999px; padding: 4px 10px; font-size: 11px; font-weight: 600; cursor: pointer; }',
      '.tab.active { background: #fafafa; color: #09090b; border-color: #fafafa; }',
      '.search { flex: 1; min-width: 120px; background: #18181b; color: #fafafa; border: 1px solid #27272a; border-radius: 8px; padding: 5px 9px; font-size: 12px; outline: none; }',
      '.search:focus { border-color: #fafafa; }',
      '.sys-panel { display: none; padding: 10px 12px; border-bottom: 1px solid #27272a; background: #141417; font-size: 11px; line-height: 1.6; color: #d4d4d8; max-height: 34vh; overflow-y: auto; white-space: pre-wrap; word-break: break-all; }',
      '.sys-panel.open { display: block; }',
      '.log-list { flex: 1; overflow-y: auto; padding: 8px 12px; font-size: 11.5px; line-height: 1.5; }',
      '.entry { padding: 6px 8px; border-bottom: 1px solid #1f1f23; word-break: break-word; white-space: pre-wrap; }',
      '.entry.error { background: rgba(239,68,68,0.12); color: #fca5a5; border-left: 2px solid #ef4444; }',
      '.entry.warn { background: rgba(245,158,11,0.10); color: #fde68a; border-left: 2px solid #f59e0b; }',
      '.entry.net { color: #6ee7b7; border-left: 2px solid #34d399; }',
      '.entry.info { color: #e4e4e7; border-left: 2px solid #3f3f46; }',
      '.meta { color: #71717a; font-size: 10px; margin-right: 6px; }',
      '.detail { color: #a1a1aa; font-size: 10.5px; margin-top: 4px; }',
      '.empty { color: #71717a; text-align: center; padding: 36px 12px; font-size: 12px; }',
      '.repl { display: flex; gap: 6px; padding: 8px 12px; border-top: 1px solid #27272a; background: #111113; flex-shrink: 0; }',
      '.repl input { flex: 1; background: #18181b; color: #fafafa; border: 1px solid #3f3f46; border-radius: 8px; padding: 7px 10px; font-size: 12px; outline: none; }',
      '.repl input:focus { border-color: #fafafa; }',
    ].join('\n');

    rescueBadgeEl = document.createElement('button');
    rescueBadgeEl.type = 'button';
    rescueBadgeEl.className = 'rescue-badge';
    rescueBadgeEl.innerHTML = '<span class="rescue-dot"></span><span>Kuro Console</span>';
    rescueBadgeEl.addEventListener('click', function () {
      openConsole();
    });
    if (hasFatalCrash) {
      rescueBadgeEl.style.display = 'flex';
    }

    panelEl = document.createElement('div');
    panelEl.className = 'overlay';
    panelEl.setAttribute('role', 'dialog');
    panelEl.setAttribute('aria-label', 'Kuro Standalone Console');

    var header = document.createElement('div');
    header.className = 'header';
    header.innerHTML =
      '<div class="title-wrap"><span class="k-chip">K</span><span>Kuro Console</span><span id="kc-counts" style="color:#71717a;font-weight:500;font-size:11px;"></span></div>' +
      '<div class="actions">' +
      '<button type="button" class="btn" id="kc-sys">Sys</button>' +
      '<button type="button" class="btn" id="kc-copy">Copy</button>' +
      '<button type="button" class="btn" id="kc-clear">Clear</button>' +
      '<button type="button" class="btn" id="kc-reload">Reload</button>' +
      '<button type="button" class="btn btn-danger" id="kc-close">Close</button>' +
      '</div>';

    var toolbar = document.createElement('div');
    toolbar.className = 'toolbar';
    toolbar.innerHTML =
      '<button type="button" class="tab active" data-filter="all">All</button>' +
      '<button type="button" class="tab" data-filter="error">Error</button>' +
      '<button type="button" class="tab" data-filter="warn">Warn</button>' +
      '<button type="button" class="tab" data-filter="net">Net</button>' +
      '<button type="button" class="tab" data-filter="info">Info</button>' +
      '<input type="search" class="search" id="kc-search" placeholder="Filter logs..." />';

    sysPanelEl = document.createElement('div');
    sysPanelEl.className = 'sys-panel';

    listEl = document.createElement('div');
    listEl.className = 'log-list';

    var repl = document.createElement('form');
    repl.className = 'repl';
    repl.innerHTML =
      '<input type="text" id="kc-repl-input" placeholder="> Eval JS expression..." autocomplete="off" spellcheck="false" />' +
      '<button type="submit" class="btn">Run</button>';

    panelEl.appendChild(header);
    panelEl.appendChild(toolbar);
    panelEl.appendChild(sysPanelEl);
    panelEl.appendChild(listEl);
    panelEl.appendChild(repl);

    shadow.appendChild(style);
    shadow.appendChild(rescueBadgeEl);
    shadow.appendChild(panelEl);
    parent.appendChild(hostEl);

    countsEl = shadow.getElementById('kc-counts');

    shadow.getElementById('kc-close').addEventListener('click', closeConsole);
    shadow.getElementById('kc-clear').addEventListener('click', function () {
      logs = [];
      renderLogs();
    });
    shadow.getElementById('kc-reload').addEventListener('click', function () {
      window.location.reload();
    });
    shadow.getElementById('kc-sys').addEventListener('click', function () {
      sysVisible = !sysVisible;
      sysPanelEl.classList.toggle('open', sysVisible);
      if (sysVisible) {
        renderSystemDiagnostics();
      }
    });
    shadow.getElementById('kc-copy').addEventListener('click', function () {
      var btn = shadow.getElementById('kc-copy');
      var payload = logs
        .map(function (item) {
          return (
            '[' +
            formatTime(item.ts) +
            '] [' +
            item.level.toUpperCase() +
            '] ' +
            item.message +
            (item.detail ? '\n' + item.detail : '')
          );
        })
        .join('\n');
      copyText(payload, function (ok) {
        btn.textContent = ok ? 'Copied!' : 'Failed';
        setTimeout(function () {
          btn.textContent = 'Copy';
        }, 1200);
      });
    });

    var filterButtons = toolbar.querySelectorAll('.tab');
    for (var i = 0; i < filterButtons.length; i += 1) {
      filterButtons[i].addEventListener('click', function (ev) {
        var btn = ev.currentTarget;
        activeFilter = btn.getAttribute('data-filter') || 'all';
        for (var j = 0; j < filterButtons.length; j += 1) {
          filterButtons[j].classList.toggle('active', filterButtons[j] === btn);
        }
        renderLogs();
      });
    }

    shadow.getElementById('kc-search').addEventListener('input', function (ev) {
      searchText = (ev.target.value || '').toLowerCase();
      renderLogs();
    });

    repl.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var input = shadow.getElementById('kc-repl-input');
      var code = (input.value || '').trim();
      if (!code) return;
      input.value = '';
      addLog('info', '> ' + code, '');
      try {
        var result = (0, eval)(code);
        addLog('info', '<- ' + safeStringify(result), '');
      } catch (err) {
        addLog('error', '<- ' + safeStringify(err), '');
      }
    });
  }

  function copyText(text, done) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(
        function () {
          done(true);
        },
        function () {
          fallbackCopy(text, done);
        }
      );
      return;
    }
    fallbackCopy(text, done);
  }

  function fallbackCopy(text, done) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      done(Boolean(ok));
    } catch (_e) {
      done(false);
    }
  }

  function renderSystemDiagnostics() {
    if (!sysPanelEl) return;
    var rootEl = document.getElementById('root');
    var rootChildren = rootEl ? rootEl.childNodes.length : -1;
    var lsKeys = [];
    try {
      for (var i = 0; i < window.localStorage.length; i += 1) {
        lsKeys.push(window.localStorage.key(i));
      }
    } catch (_e) {
      lsKeys.push('[blocked]');
    }

    var lines = [
      'URL: ' + window.location.href,
      'Online: ' + String(navigator.onLine),
      'Viewport: ' + window.innerWidth + 'x' + window.innerHeight + ' (dpr ' + (window.devicePixelRatio || 1) + ')',
      'Theme: ' + (document.documentElement.dataset.theme || 'unset'),
      '#root mounted children: ' + rootChildren,
      'IndexedDB available: ' + String(typeof window.indexedDB !== 'undefined'),
      'localStorage keys: ' + lsKeys.join(', '),
      'UA: ' + navigator.userAgent,
    ];
    sysPanelEl.textContent = lines.join('\n');

    if (typeof window.indexedDB !== 'undefined') {
      try {
        var req = window.indexedDB.open('kuro_db');
        req.onsuccess = function () {
          var db = req.result;
          var stores = Array.prototype.slice.call(db.objectStoreNames || []);
          sysPanelEl.textContent += '\nkuro_db v' + db.version + ' stores: [' + stores.join(', ') + ']';
          db.close();
        };
        req.onerror = function () {
          sysPanelEl.textContent += '\nkuro_db open ERROR: ' + safeStringify(req.error);
        };
      } catch (e) {
        sysPanelEl.textContent += '\nkuro_db check exception: ' + safeStringify(e);
      }
    }
  }

  function renderLogs() {
    if (!listEl) return;
    var errCount = 0;
    var warnCount = 0;
    var filtered = [];

    for (var i = 0; i < logs.length; i += 1) {
      var item = logs[i];
      if (item.level === 'error') errCount += 1;
      if (item.level === 'warn') warnCount += 1;
      if (activeFilter !== 'all' && item.level !== activeFilter) continue;
      if (searchText) {
        var hay = (item.message + ' ' + item.detail).toLowerCase();
        if (hay.indexOf(searchText) === -1) continue;
      }
      filtered.push(item);
    }

    if (countsEl) {
      countsEl.textContent = '(' + logs.length + ' · ' + errCount + ' err · ' + warnCount + ' warn)';
    }

    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="empty">No matching logs.</div>';
      return;
    }

    var frag = document.createDocumentFragment();
    for (var k = 0; k < filtered.length; k += 1) {
      var log = filtered[k];
      var row = document.createElement('div');
      row.className = 'entry ' + log.level;

      var meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = formatTime(log.ts) + ' [' + log.level.toUpperCase() + ']';
      row.appendChild(meta);

      var msg = document.createElement('span');
      msg.textContent = log.message;
      row.appendChild(msg);

      if (log.detail) {
        var det = document.createElement('div');
        det.className = 'detail';
        det.textContent = log.detail;
        row.appendChild(det);
      }
      frag.appendChild(row);
    }

    listEl.innerHTML = '';
    listEl.appendChild(frag);
    listEl.scrollTop = listEl.scrollHeight;
  }

  function openConsole() {
    ensureMount();
    if (!panelEl) return;
    isOpen = true;
    panelEl.classList.add('open');
    renderLogs();
    if (sysVisible) {
      renderSystemDiagnostics();
    }
  }

  function closeConsole() {
    isOpen = false;
    if (panelEl) {
      panelEl.classList.remove('open');
    }
  }

  // 6. Global Long-Press Logo Detection (650ms) — independent of React
  function isLogoElement(node) {
    var el = node;
    while (el && el.nodeType === 1) {
      if (el.hasAttribute && el.hasAttribute('data-kuro-logo')) {
        return true;
      }
      if (el.tagName === 'IMG') {
        var src = el.getAttribute('src') || '';
        if (src.indexOf('kuro-mark.svg') !== -1 || src.indexOf('ca-logo.svg') !== -1) {
          return true;
        }
      }
      el = el.parentElement;
    }
    return false;
  }

  var pressTimer = null;
  var pressStartX = 0;
  var pressStartY = 0;

  function clearPress() {
    if (pressTimer !== null) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
  }

  function startPress(target, clientX, clientY) {
    clearPress();
    if (!isLogoElement(target)) return;
    pressStartX = clientX;
    pressStartY = clientY;
    pressTimer = setTimeout(function () {
      pressTimer = null;
      try {
        if (navigator.vibrate) navigator.vibrate(25);
      } catch (_e) {
        // ignore
      }
      openConsole();
    }, LONG_PRESS_MS);
  }

  document.addEventListener(
    'pointerdown',
    function (ev) {
      if (ev.button !== undefined && ev.button !== 0) return;
      startPress(ev.target, ev.clientX || 0, ev.clientY || 0);
    },
    true
  );

  document.addEventListener(
    'pointermove',
    function (ev) {
      if (pressTimer === null) return;
      var dx = Math.abs((ev.clientX || 0) - pressStartX);
      var dy = Math.abs((ev.clientY || 0) - pressStartY);
      if (dx > MOVE_CANCEL_PX || dy > MOVE_CANCEL_PX) {
        clearPress();
      }
    },
    true
  );

  document.addEventListener('pointerup', clearPress, true);
  document.addEventListener('pointercancel', clearPress, true);

  // Prevent browser save-image / context menu from interrupting long-press on logo
  document.addEventListener(
    'contextmenu',
    function (ev) {
      if (isLogoElement(ev.target)) {
        ev.preventDefault();
      }
    },
    true
  );

  // Desktop rescue shortcut: Ctrl + Shift + K
  document.addEventListener(
    'keydown',
    function (ev) {
      if (ev.ctrlKey && ev.shiftKey && (ev.key === 'K' || ev.key === 'k')) {
        ev.preventDefault();
        if (isOpen) closeConsole();
        else openConsole();
      }
    },
    true
  );

  window.__kuroConsole = {
    __installed: true,
    open: openConsole,
    close: closeConsole,
    toggle: function () {
      if (isOpen) closeConsole();
      else openConsole();
    },
    log: function (msg) {
      addLog('info', msg, '');
    },
    getLogs: function () {
      return logs.slice();
    },
  };

  // Inject touch-callout guard as soon as DOM head is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureMount, { once: true });
  } else {
    ensureMount();
  }

  addLog('info', '[KuroConsole] Standalone console ready (long-press logo 0.65s or Ctrl+Shift+K).', '');
})();
