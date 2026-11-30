// 치지직 방송 화면 위 반투명 가사 오버레이 (content script)
// 엔진(서비스 워커) 상태를 받아서 보여주기만 함. 사이드패널을 닫아도 동작
(() => {
  if (window.top !== window) return;
  if (window.__sslvOverlay) return;
  window.__sslvOverlay = true;
  // 확장 업데이트 전 버전이 남긴 오버레이 정리
  document.getElementById('sslv-overlay-host')?.remove();

  const NUDGE_MS = 500;
  const cfg = {
    displayMode: 'panel',
    alpha: 0.45,       // 배경 불투명도
    font: 26,          // 지금 줄 글자 크기(px)
    showTr: true,
    box: null,         // { x, y, w } 화면 기준 px
  };
  let st = null;
  let port = null;
  let alive = true;

  // ===== 확장 연결 확인 / 정리 =====
  // 확장을 업데이트·새로고침하면 이 탭에 남은 예전 스크립트는 확장 기능을 못 씀 ("Extension context invalidated")
  // → 그걸 감지하면 이벤트·타이머·화면 요소를 전부 치우고 조용히 끝냄
  const cleanups = [];
  const extOk = () => {
    try { return !!chrome.runtime?.id; } catch { return false; }
  };
  function teardown() {
    if (!alive) return;
    alive = false;
    for (const fn of cleanups.splice(0)) { try { fn(); } catch { /* 무시 */ } }
    try { host.remove(); } catch { /* 무시 */ }
  }
  /** 이벤트 등록 + 정리 목록에 추가 */
  const listen = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };
  const every = (fn, ms) => {
    const id = setInterval(() => {
      if (!extOk()) return teardown();
      try { fn(); } catch { /* 한 번 실패는 무시 */ }
    }, ms);
    cleanups.push(() => clearInterval(id));
  };
  /** 확장 저장소 쓰기 (연결 끊겼으면 정리하고 끝) */
  const save = (obj) => {
    if (!extOk()) return teardown();
    try { chrome.storage.local.set(obj).catch(() => {}); } catch { teardown(); }
  };

  // ===== DOM (Shadow DOM으로 페이지 스타일과 분리) =====
  const host = document.createElement('div');
  host.id = 'sslv-overlay-host';
  host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      .box {
        position: fixed;
        min-width: 240px;
        max-width: 96vw;
        box-sizing: border-box;
        padding: 10px 16px 12px;
        border-radius: 14px;
        background: rgba(10, 10, 16, var(--alpha, .45));
        color: #fff;
        font-family: "Pretendard", "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans JP", system-ui, sans-serif;
        text-align: center;
        resize: horizontal;
        overflow: hidden;
        user-select: none;
        backdrop-filter: blur(2px);
        transition: background .2s;
      }
      .box.hidden { display: none; }
      .shadow { text-shadow: 0 1px 3px rgba(0,0,0,.9), 0 0 8px rgba(0,0,0,.6); }
      .head {
        display: flex; align-items: center; gap: 6px;
        font-size: 12px; color: rgba(255,255,255,.65);
        cursor: grab; min-height: 18px;
      }
      .head:active { cursor: grabbing; }
      .title { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; }
      .tools { display: none; gap: 3px; flex-wrap: wrap; justify-content: flex-end; }
      .box:hover .tools { display: flex; }
      button {
        all: unset; cursor: pointer; font-size: 11px; line-height: 1;
        padding: 4px 6px; border-radius: 5px;
        background: rgba(255,255,255,.12); color: #fff;
      }
      button:hover { background: rgba(255,255,255,.28); }
      button.on { background: rgba(139,123,255,.6); }
      .mode { font-weight: 800; padding: 3px 8px; border-radius: 999px; flex: none; }
      .mode.auto { background: rgba(139,123,255,.85); }
      .mode.tap { background: rgba(245,165,36,.9); color: #1a1300; }
      .box.tap .cur .o { color: #ffd38a; }
      .lines { margin-top: 4px; }
      .ln { cursor: pointer; border-radius: 6px; padding: 1px 4px; }
      .ln:hover { background: rgba(255,255,255,.06); }
      .prev, .next { font-size: calc(var(--font) * .62); color: rgba(255,255,255,.55); line-height: 1.35; min-height: 1.35em; }
      .cur { font-size: var(--font); font-weight: 800; line-height: 1.3; margin: 3px 0 0; }
      .tr { font-size: calc(var(--font) * .68); color: #d9d4ff; font-weight: 600; line-height: 1.35; margin-top: 2px; }
      .prev .tr, .next .tr { display: none; }
      .no-tr .tr { display: none; }
      .info { font-size: 11px; color: rgba(255,255,255,.55); margin-top: 4px; min-height: 14px; }
    </style>
    <div class="box hidden" part="box">
      <div class="head">
        <button class="mode" data-act="mode" title="눌러서 자동 싱크 ↔ 직접 넘기기"></button>
        <span class="title shadow"></span>
        <span class="tools">
          <button data-act="sync" title="싱크 시작 (첫 소절)">▶</button>
          <button data-act="restart" title="처음부터 다시">⟲</button>
          <button data-act="later" title="가사 0.5초 늦추기">−0.5</button>
          <button data-act="earlier" title="가사 0.5초 당기기">+0.5</button>
          <button data-act="alphaDown" title="더 투명하게">◌</button>
          <button data-act="alphaUp" title="덜 투명하게">●</button>
          <button data-act="fontDown" title="글자 작게">A−</button>
          <button data-act="fontUp" title="글자 크게">A+</button>
          <button data-act="tr" title="번안 보이기/숨기기">번안</button>
          <button data-act="close" title="오버레이 끄기 (사이드패널 표시로)">✕</button>
        </span>
      </div>
      <div class="lines">
        <div class="ln prev shadow"></div>
        <div class="ln cur shadow"><div class="o"></div><div class="tr"></div></div>
        <div class="ln next shadow"></div>
      </div>
      <div class="info shadow"></div>
    </div>`;
  const box = root.querySelector('.box');
  const el = {
    title: root.querySelector('.title'),
    prev: root.querySelector('.prev'),
    cur: root.querySelector('.cur'),
    curO: root.querySelector('.cur .o'),
    curTr: root.querySelector('.cur .tr'),
    next: root.querySelector('.next'),
    info: root.querySelector('.info'),
    trBtn: root.querySelector('[data-act="tr"]'),
  };

  const mount = () => {
    // 전체화면이면 전체화면 요소 안으로 옮겨야 보임
    const fs = document.fullscreenElement;
    const parent = fs && !/^(VIDEO|IFRAME|IMG|CANVAS)$/.test(fs.tagName) ? fs : document.documentElement;
    if (host.parentNode !== parent) parent.appendChild(host);
  };
  listen(document, 'fullscreenchange', () => { mount(); clampBox(); });
  mount();

  // ===== 설정 =====
  const applyStyle = () => {
    box.style.setProperty('--alpha', String(cfg.alpha));
    box.style.setProperty('--font', `${cfg.font}px`);
    box.classList.toggle('no-tr', !cfg.showTr);
    el.trBtn.classList.toggle('on', cfg.showTr);
  };

  const defaultBox = () => {
    const w = Math.min(720, Math.round(window.innerWidth * 0.6));
    return { x: Math.round((window.innerWidth - w) / 2), y: Math.round(window.innerHeight * 0.68), w };
  };

  const placeBox = () => {
    const b = cfg.box || defaultBox();
    box.style.left = `${b.x}px`;
    box.style.top = `${b.y}px`;
    box.style.width = `${b.w}px`;
  };

  function clampBox() {
    const r = box.getBoundingClientRect();
    if (!r.width) return;
    const x = Math.max(0, Math.min(window.innerWidth - Math.min(r.width, window.innerWidth), r.left));
    const y = Math.max(0, Math.min(window.innerHeight - Math.min(r.height, window.innerHeight), r.top));
    box.style.left = `${x}px`;
    box.style.top = `${y}px`;
  }
  listen(window, 'resize', () => { if (!extOk()) return teardown(); clampBox(); });

  const saveBox = () => {
    const r = box.getBoundingClientRect();
    cfg.box = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width) };
    save({ overlayBox: cfg.box });
  };

  const loadCfg = async () => {
    try {
      if (!extOk()) return teardown();
      const s = await chrome.storage.local.get(['displayMode', 'overlayAlpha', 'overlayFont', 'showTr', 'overlayBox']);
      cfg.displayMode = s.displayMode || 'panel';
      if (typeof s.overlayAlpha === 'number') cfg.alpha = s.overlayAlpha;
      if (typeof s.overlayFont === 'number') cfg.font = s.overlayFont;
      cfg.showTr = s.showTr !== false;
      cfg.box = s.overlayBox || null;
    } catch { /* 확장이 다시 로드됨 */ }
    applyStyle();
    placeBox();
    render(true);
  };

  const onStorage = (ch, area) => {
    if (area !== 'local') return;
    if (ch.displayMode) cfg.displayMode = ch.displayMode.newValue || 'panel';
    if (ch.showTr) cfg.showTr = ch.showTr.newValue !== false;
    if (ch.overlayAlpha) cfg.alpha = ch.overlayAlpha.newValue ?? cfg.alpha;
    if (ch.overlayFont) cfg.font = ch.overlayFont.newValue ?? cfg.font;
    if ('overlayBox' in ch) { cfg.box = ch.overlayBox.newValue || null; placeBox(); }
    applyStyle();
    render(true);
  };
  try {
    chrome.storage.onChanged.addListener(onStorage);
    cleanups.push(() => { try { chrome.storage.onChanged.removeListener(onStorage); } catch { /* 무시 */ } });
  } catch { /* 무시 */ }

  // ===== 드래그 (제목 줄) / 폭 조절 =====
  (() => {
    const head = root.querySelector('.head');
    let sx = 0, sy = 0, bx = 0, by = 0, dragging = false;
    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      head.setPointerCapture(e.pointerId);
      const r = box.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY; bx = r.left; by = r.top;
      e.preventDefault();
    });
    head.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      box.style.left = `${bx + e.clientX - sx}px`;
      box.style.top = `${by + e.clientY - sy}px`;
    });
    const end = (e) => {
      if (!dragging) return;
      dragging = false;
      try { head.releasePointerCapture(e.pointerId); } catch { /* 이미 해제 */ }
      clampBox();
      saveBox();
    };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);
    // 오른쪽 아래 모서리로 폭 조절 → 저장
    let t = null;
    const ro = new ResizeObserver(() => {
      clearTimeout(t);
      t = setTimeout(() => { if (alive && !box.classList.contains('hidden')) saveBox(); }, 400);
    });
    ro.observe(box);
    cleanups.push(() => { ro.disconnect(); clearTimeout(t); });
  })();

  // ===== 버튼 =====
  const cmd = (name, args = {}) => {
    try { port?.postMessage({ type: 'cmd', name, args }); } catch { /* 재연결 대기 */ }
  };
  // 오버레이 버튼은 포커스를 가져가지 않음 → 누른 뒤에도 키보드(Space 등)는 치지직 플레이어로 감
  root.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  root.querySelector('.tools').addEventListener('click', (e) => {
    const act = e.target.closest('button')?.dataset.act;
    const set = save;
    switch (act) {
      case 'restart': cmd('restartSync'); break;
      case 'sync': cmd(st?.anchor == null ? 'syncNow' : 'pauseToggle'); break;
      case 'mode': cmd('toggleMode'); break;
      case 'later': cmd('nudge', { ms: -NUDGE_MS }); break;
      case 'earlier': cmd('nudge', { ms: NUDGE_MS }); break;
      case 'alphaDown': set({ overlayAlpha: Math.max(0, Math.round((cfg.alpha - 0.1) * 10) / 10) }); break;
      case 'alphaUp': set({ overlayAlpha: Math.min(0.9, Math.round((cfg.alpha + 0.1) * 10) / 10) }); break;
      case 'fontDown': set({ overlayFont: Math.max(14, cfg.font - 2) }); break;
      case 'fontUp': set({ overlayFont: Math.min(60, cfg.font + 2) }); break;
      case 'tr': set({ showTr: !cfg.showTr }); break;
      case 'close': set({ displayMode: 'panel' }); break;
    }
  });
  const modeBtn = root.querySelector('.mode');
  modeBtn.addEventListener('click', (e) => { e.stopPropagation(); cmd('toggleMode'); });
  modeBtn.addEventListener('pointerdown', (e) => e.stopPropagation()); // 드래그 시작 안 되게

  // 줄 클릭 → 그 줄을 지금 부르는 중으로
  for (const k of ['prev', 'cur', 'next']) {
    el[k].addEventListener('click', () => {
      const i = Number(el[k].dataset.i);
      if (Number.isInteger(i) && i >= 0) cmd('lineClick', { i });
    });
  }

  // ===== 표시 =====
  const activeIndex = () => {
    if (!st?.lines?.length) return -1;
    if (st.synced && st.mode === 'auto') {
      if (st.anchor == null) return -1;
      const pos = (((st.pausedAt || Date.now()) - st.anchor) / 1000) * (st.rate || 1);
      const L = st.lines;
      let lo = 0, hi = L.length - 1, ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (L[mid].t <= pos) { ans = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return ans;
    }
    return st.tapIndex;
  };

  const lineAt = (i, dir) => {
    // 빈 줄은 건너뛰고 앞/뒤의 실제 가사
    const L = st.lines;
    for (let k = i; k >= 0 && k < L.length; k += dir) if (L[k].text) return k;
    return -1;
  };

  let shownIdx = -2;
  let shownVersion = -1;

  function render(force = false) {
    const visible = cfg.displayMode !== 'panel' && (st?.running || st?.free) && st?.current;
    box.classList.toggle('hidden', !visible);
    if (!visible) return;

    el.title.textContent = `${st.current.title} · ${st.current.artist}`;
    const auto = st.synced && st.mode === 'auto';
    modeBtn.textContent = auto ? (st.estimated ? '자동(추정)' : st.learned ? '자동(내 싱크)' : '자동 싱크') : '직접 넘기기';
    modeBtn.className = `mode ${auto ? 'auto' : 'tap'}`;
    box.classList.toggle('tap', !auto);
    root.querySelector('[data-act="later"]').textContent = auto ? '−0.5' : '◀';
    root.querySelector('[data-act="earlier"]').textContent = auto ? '+0.5' : '▶';
    const syncB = root.querySelector('[data-act="sync"]');
    syncB.style.display = auto ? '' : 'none';
    syncB.textContent = st.anchor == null || st.pausedAt ? '▶' : '⏸';
    syncB.title = st.anchor == null ? '싱크 시작 (첫 소절)' : st.pausedAt ? '계속' : '일시정지';
    const idx = activeIndex();
    if (!force && idx === shownIdx && st.linesVersion === shownVersion) return;
    shownIdx = idx;
    shownVersion = st.linesVersion;

    const L = st.lines;
    if (!L.length) {
      el.prev.textContent = '';
      el.curO.textContent = st.placeholder || '';
      el.curTr.textContent = '';
      el.next.textContent = '';
      el.cur.dataset.i = '';
      return;
    }
    const ci = idx >= 0 ? lineAt(idx, -1) : -1;
    const pi = ci >= 0 ? lineAt(ci - 1, -1) : -1;
    const ni = lineAt(ci + 1, 1);
    const set = (node, i) => { node.textContent = i >= 0 ? L[i].text : ''; node.dataset.i = i >= 0 ? String(i) : ''; };
    set(el.prev, pi);
    el.curO.textContent = ci >= 0 ? L[ci].text : '♪';
    el.curTr.textContent = ci >= 0 ? L[ci].tr || '' : '';
    el.cur.dataset.i = ci >= 0 ? String(ci) : '';
    set(el.next, ni);
  }

  function tickInfo() {
    if (!(st?.running || st?.free) || box.classList.contains('hidden')) return;
    let info = '';
    if (st.lines.length && st.synced && st.mode === 'auto') {
      if (st.anchor == null) info = st.joinedMidway ? '지금 부르는 줄을 누르거나 ▶' : '▶ 싱크를 눌러 시작';
      else if (st.pausedAt) info = '⏸ 일시정지 · ▶ 계속';
      else {
        const pos = (((st.pausedAt || Date.now()) - st.anchor) / 1000) * (st.rate || 1);
        const first = st.lines.find((l) => l.text && l.text !== '♪') || st.lines[0];
        if (pos < first.t) info = `전주 · ${(first.t - pos).toFixed(1)}초`;
        else if (st.estimated) info = '추정 싱크 · 어긋나면 지금 줄을 누르기';
      }
    } else if (st.lines.length) {
      info = '';
    }
    if (st.flash && Date.now() - st.flash.at < 2500) info = st.flash.text;
    if (el.info.textContent !== info) el.info.textContent = info;
  }

  every(() => { render(); tickInfo(); }, 100);

  // ===== 엔진 연결 =====
  function connect() {
    if (!alive) return;
    if (!extOk()) return teardown();
    try {
      port = chrome.runtime.connect({ name: 'view:overlay' });
    } catch {
      // 확장이 업데이트/삭제됨 → 이 페이지의 오래된 스크립트는 정리
      return teardown();
    }
    port.onMessage.addListener((msg) => {
      if (msg?.type === 'state') {
        st = msg.state;
        render(true);
      }
    });
    port.onDisconnect.addListener(() => {
      port = null;
      if (!extOk()) return teardown();
      setTimeout(connect, 1000);
    });
  }
  every(() => { try { port?.postMessage({ type: 'ping' }); } catch { /* 재연결 대기 */ } }, 20000);

  loadCfg();
  connect();
})();
