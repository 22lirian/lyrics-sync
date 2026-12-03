// 사이드패널 = 화면 + 조작판. 로직은 백그라운드 엔진(lib/engine.js)에 있음
import { parseSlug, searchStreamers, lineupNow } from './lib/songstudio.js';
import { searchByQuery, clearMapping, clearAllMappings, storageStats, cleanTitle, splitArtist } from './lib/lyrics.js';
import { daumWebSearch, smartSearch } from './lib/websearch.js';
import { importPresets, exportPresets, clearPresets, loadPresets, urlOrigins } from './lib/presets.js';
import { connectEngine, activeIndexOf } from './lib/client.js';

const $ = (id) => document.getElementById(id);
const NUDGE_MS = 500;

const ui = {
  st: null,             // 엔진 상태
  searchSeq: 0,         // 검색 순번 (늦게 온 나무위키 결과 버리기)
  namuSearch: true,     // 검색창 → 나무위키 검색 연동
  linesVersion: -1,
  lineEls: [],
  activeIndex: -2,
  fontSize: 20,
  showTr: true,
  displayMode: 'panel', // 'panel' | 'overlay' | 'both'
  tab: 'lyrics',        // 'lyrics' | 'queue'
  searchTarget: null,   // { id, title, artist }
  failedShownFor: null, // 자동 실패 후보를 이미 띄운 곡 id
  flashAt: 0,
};

const store = {
  get: (k) => chrome.storage.local.get(k),
  set: (o) => chrome.storage.local.set(o),
};

const engine = connectEngine(onState);

// ===== 설정 불러오기 =====
async function loadSettings() {
  const s = await store.get(['slug', 'streamer', 'fontSize', 'showTr', 'panelTab', 'displayMode', 'kakaoKey', 'showLog', 'namuSearch', 'theme']);
  setTheme(s.theme || 'auto', false);
  setShowLog(!!s.showLog, false);
  setNamuSearch(s.namuSearch !== false, false);
  if (s.streamer?.slug) {
    ui.streamer = s.streamer;
    $('slug').value = s.streamer.name || s.streamer.slug;
  } else {
    $('slug').value = s.slug || '';
  }
  if (s.fontSize) setFont(s.fontSize, false);
  if (s.showTr === false) setShowTr(false, false);
  setTab('queue', false); // 패널을 열면 항상 검색 탭부터
  setDisplayMode(s.displayMode || 'panel', false);
  if (s.kakaoKey) {
    $('kakaoKey').value = s.kakaoKey;
    setKakaoStatus('키 저장됨 · 새 곡은 다음 검색으로 먼저 식별해요', 'ok');
  }
}

// ===== 표시 설정 =====
function setFont(px, save = true) {
  ui.fontSize = Math.max(12, Math.min(48, px));
  document.documentElement.style.setProperty('--lyric-size', `${ui.fontSize}px`);
  if (save) store.set({ fontSize: ui.fontSize });
}

function setShowTr(on, save = true) {
  ui.showTr = on;
  document.body.classList.toggle('no-tr', !on);
  $('trBtn').classList.toggle('on', on);
  if (save) store.set({ showTr: on });
}

function setTheme(mode, save = true) {
  document.documentElement.dataset.theme = mode;
  for (const r of document.querySelectorAll('input[name="theme"]')) r.checked = r.value === mode;
  if (save) store.set({ theme: mode });
}
for (const r of document.querySelectorAll('input[name="theme"]')) r.addEventListener('change', () => { if (r.checked) setTheme(r.value); });

function setDisplayMode(mode, save = true) {
  if (save && mode !== 'panel') chrome.runtime.sendMessage({ type: 'inject-overlay' }).catch(() => {});
  ui.displayMode = mode;
  document.body.classList.toggle('mode-overlay', mode === 'overlay');
  for (const r of document.querySelectorAll('input[name="displayMode"]')) r.checked = r.value === mode;
  if (save) store.set({ displayMode: mode });
  updateOverlayInfo();
}

// ===== 모드 스위치 =====
function renderMode(st) {
  const hasLines = st.lines.length > 0;
  const auto = st.synced && st.mode === 'auto';
  $('modeAuto').textContent = st.estimated ? '자동(추정)' : '자동 싱크';
  $('modeAuto').classList.toggle('on', auto);
  $('modeTap').classList.toggle('on', !auto);
  $('modeAuto').setAttribute('aria-checked', String(auto));
  $('modeTap').setAttribute('aria-checked', String(!auto));
  $('modeAuto').disabled = hasLines && !st.synced;
  $('modeAuto').title = hasLines && !st.synced ? '이 곡은 싱크 가사가 없어요' : '가사 타이밍대로 자동으로 넘어가요';
  document.body.classList.toggle('mode-tap', !auto);
  $('modeHint').textContent = auto
    ? st.estimated
      ? '싱크 가사가 없어 곡 길이로 추정한 타이밍 · 줄을 누르면 거기서부터 이어서 자동'
      : st.learned
        ? '지난번에 내가 맞춘 싱크 · 어긋나면 줄을 누르면 고쳐서 다시 기억해요'
        : '타이밍대로 자동 · 가사 줄을 누르면 그 줄부터 이어서 자동'
    : hasLines && !st.synced
      ? '싱크 가사가 없는 곡 · [다음 줄 ▶]으로 끝까지 넘기면 이 싱크를 기억해서 다음부터 자동'
      : st.estimated
        ? '처음부터 끝까지 [다음 줄 ▶]으로 넘기면 그 타이밍을 기억해서 다음부터 자동'
        : '[다음 줄 ▶]으로 한 줄씩 · 줄을 누르면 그 줄로';
  // 조작 버튼도 모드에 맞게
  $('syncBtn').classList.toggle('hidden', !auto);
  // 흐르기 전: ▶ 싱크 / 흐르는 중: ⏸ 멈춤 / 멈춘 상태: ▶ 계속
  $('syncBtn').textContent = st.anchor == null ? '▶ 싱크' : st.pausedAt ? '▶ 계속' : '⏸ 멈춤';
  $('syncBtn').classList.toggle('on', !!st.pausedAt);
  $('endBtn').disabled = !st.current && !st.running;
  $('restartBtn').disabled = !st.lines.length;
  $('laterBtn').textContent = auto ? '−0.5' : '◀ 이전 줄';
  $('earlierBtn').textContent = auto ? '+0.5' : '다음 줄 ▶';
  $('laterBtn').title = auto ? '가사가 너무 빠를 때' : '이전 줄';
  $('earlierBtn').title = auto ? '가사가 너무 느릴 때' : '다음 줄';
}

// ===== 탭 =====
function setTab(name, save = true) {
  ui.tab = name;
  $('tabBtnLyrics').classList.toggle('active', name === 'lyrics');
  $('tabBtnQueue').classList.toggle('active', name === 'queue');
  $('tabLyrics').classList.toggle('active', name === 'lyrics');
  $('tabQueue').classList.toggle('active', name === 'queue');
  if (save) store.set({ panelTab: name });
  if (name === 'lyrics') {
    ui.activeIndex = -2; // 돌아오면 지금 줄로 다시 스크롤
  }
}
for (const b of document.querySelectorAll('.tab')) b.addEventListener('click', () => setTab(b.dataset.tab));

/** 셋리스트 탭 배지: 직접 골라야 하는 곡 수 (지금 곡 실패 + 미리 찾기 못 찾음) */
function updateBadge(st) {
  const n = st.queue.filter((q) => q.status === 'waiting' && (q.prep === 'none' || q.prep === 'error')).length + (st.failed ? 1 : 0);
  const b = $('queueBadge');
  b.textContent = String(n);
  b.classList.toggle('hidden', n === 0);
}

const fmt = (sec) => {
  const s = Math.max(0, sec);
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

// ===== 엔진 상태 → 화면 =====
function onState(st) {
  const prev = ui.st;
  ui.st = st;

  $('status').textContent = st.status.text;
  $('status').className = `status ${st.status.kind}`;
  const b = $('runBtn');
  b.textContent = st.running ? '정지' : '불러오기';
  document.body.classList.toggle('ss-on', !!st.running);
  $('queueTabLabel').textContent = st.running ? '셋리스트·검색' : '검색';
  if (!ui.searchTarget) $('searchTarget').textContent = searchHint();
  $('ssGroup').classList.toggle('on', !!st.running);
  $('ssToggleText').textContent = st.running ? `🎤 ${st.streamerName || st.slug} 공연 따라가는 중` : '🎤 송스튜디오 공연 불러오기';
  if (st.running && !prev?.running) setSsOpen(true);
  if (!st.running && prev?.running) setSsOpen(false);
  if (!prev) $('searchInput').focus(); // 처음 열면 검색칸에 바로 입력
  b.classList.toggle('stop', st.running);
  b.classList.toggle('primary', !st.running);
  if (st.slug && document.activeElement !== $('slug') && !$('slug').value) $('slug').value = st.streamerName || st.slug;

  $('songTitle').textContent = st.current?.title || '—';
  $('songArtist').textContent = st.current?.artist || '';
  $('nextSong').textContent = st.next ? `다음 · ${st.next.artist} - ${st.next.title}` : '';
  $('source').textContent = st.source;
  // 번안이 있으면 "다른 번안 찾기", 없으면 "번안 찾기"
  $('retryTrBtn').textContent = st.hasTr ? '다른 번안 찾기' : '번안 찾기';
  $('retryTrBtn').title = st.hasTr ? '지금 붙은 번안은 빼고 다른 번안 문서를 찾아요 (못 찾으면 지금 번안 유지)' : '번안 문서를 지금 찾아요';
  renderNames(st);
  const log = (st.namuLog || []).join('\n');
  if ($('namuLog').textContent !== log) $('namuLog').textContent = log || '(아직 기록 없음)';
  renderMode(st);

  if (st.linesVersion !== ui.linesVersion || (!st.lines.length && st.placeholder !== ui.placeholderShown)) {
    ui.linesVersion = st.linesVersion;
    ui.placeholderShown = st.lines.length ? null : st.placeholder;
    renderLines(prev && prev.current?.id === st.current?.id && prev.lines.length > 0);
  }
  renderQueue(st.queue);
  renderMySet(st);
  updateBadge(st);

  // 곡이 바뀌면 그 곡 검색창은 닫기 (다른 대기 곡을 고르는 중이면 유지)
  if (prev && prev.current?.id !== st.current?.id && ui.searchTarget) {
    const t = st.queue.find((q) => String(q.id) === String(ui.searchTarget.id));
    if (!t || t.status !== 'waiting') closeSearch();
  }
  // 지금 곡 자동 실패 → 후보 띄우기 (곡마다 한 번)
  if (st.failed && st.current && ui.failedShownFor !== st.current.id) {
    ui.failedShownFor = st.current.id;
    openSearch(st.failed.candidates, true, st.current);
  }
  updateOverlayInfo();
  if (st.flash && st.flash.at !== ui.flashAt) {
    ui.flashAt = st.flash.at;
    flashInfo(st.flash.text);
  }
}

function renderLines(keepScroll) {
  const st = ui.st;
  const box = $('lyrics');
  const top = box.scrollTop;
  box.innerHTML = '';
  ui.lineEls = [];
  ui.activeIndex = -2;
  if (!st.lines.length) {
    const d = document.createElement('div');
    d.className = 'placeholder';
    d.textContent = st.placeholder || '';
    box.appendChild(d);
    return;
  }
  ui.lineEls = st.lines.map((ln, i) => {
    const d = document.createElement('div');
    d.className = 'line' + (ln.text ? '' : ' blank');
    const o = document.createElement('div');
    o.className = 'orig';
    o.textContent = ln.text;
    d.appendChild(o);
    if (ln.tr) {
      const t = document.createElement('div');
      t.className = 'tr';
      t.textContent = ln.tr;
      d.appendChild(t);
    }
    d.addEventListener('click', () => engine.cmd('lineClick', { i }));
    box.appendChild(d);
    return d;
  });
  box.scrollTop = keepScroll ? top : 0;
}

const PREP_LABEL = {
  searching: ['찾는 중…', ''],
  ok: ['가사', 'ok'],
  tr: ['가사+번안', 'ok'],
  none: ['못 찾음', 'bad'],
  error: ['오류', 'bad'],
};

let lastQueueKey = '';
function renderQueue(queue) {
  const key = JSON.stringify(queue);
  if (key === lastQueueKey) return;
  lastQueueKey = key;
  const box = $('queue');
  box.innerHTML = '';
  queue.forEach((q, i) => {
    const d = document.createElement('div');
    d.className = `q ${q.status}`;
    const n = document.createElement('span');
    n.textContent = String(i + 1).padStart(2, '0');
    const t = document.createElement('span');
    t.className = 'qt';
    t.textContent = `${q.title} · ${q.artist}`;
    d.append(n, t);
    if (q.status === 'waiting' && q.prep && PREP_LABEL[q.prep]) {
      const b = document.createElement('span');
      b.className = `prep ${PREP_LABEL[q.prep][1]}`;
      b.textContent = PREP_LABEL[q.prep][0];
      d.appendChild(b);
    }
    if (q.status === 'waiting' && (q.prep === 'ok' || q.prep === 'tr')) {
      const pv = document.createElement('span');
      pv.className = 'pv';
      pv.textContent = '보기';
      pv.title = '미리 찾아 둔 가사·번안 보기';
      pv.addEventListener('click', (e) => { e.stopPropagation(); openPreview(q); });
      d.appendChild(pv);
    }
    const s = document.createElement('span');
    s.className = 'st';
    s.textContent = q.status;
    d.appendChild(s);
    if (q.status !== 'finished') {
      d.classList.add('clickable');
      d.title = '눌러서 이 곡 가사 직접 고르기';
      d.addEventListener('click', () => onQueueClick(q));
    }
    box.appendChild(d);
  });
}

// 오버레이 연결 상태 (설정 칸 + 오버레이 모드 안내)
function updateOverlayInfo() {
  const st = ui.st;
  if (!st) return;
  let text;
  if (ui.displayMode === 'panel') text = '';
  else if (!st.running && !st.free) text = '오버레이: 가사를 띄우면 나타나요';
  else if (!st.overlays) text = '⚠ 오버레이가 붙은 치지직·유튜브 탭이 없어요. 탭을 열거나 새로고침해 주세요.';
  else if (!st.current) text = `오버레이 연결됨 (탭 ${st.overlays}개) · 곡이 시작되면 떠요`;
  else text = `오버레이 연결됨 (탭 ${st.overlays}개)`;
  for (const id of ['overlayInfo', 'overlayInfo2']) {
    const el = $(id);
    if (!el) continue;
    el.textContent = text;
    el.className = `hint-dim ${text.startsWith('⚠') ? 'error' : st.overlays ? 'ok' : ''}`;
  }
}

// ===== 매 프레임 =====
let flashUntil = 0;
function flashInfo(text) {
  $('syncInfo').textContent = text;
  flashUntil = Date.now() + 2500;
}

function tick() {
  const st = ui.st;
  if (!st) return;
  const idx = activeIndexOf(st);
  let info = '';
  if (st.lines.length) {
    if (st.synced && st.mode === 'auto') {
      const delay = (st.delayMs / 1000).toFixed(1);
      if (st.anchor == null) {
        info = st.free ? '노래가 시작되면 ▶ 싱크를 누르세요 · 부르는 중이면 지금 줄을 누르면 거기서부터'
          : st.joinedMidway ? '곡 중간에 시작했어요 · 지금 부르는 줄을 누르면 거기서부터 맞춰요' : '▶ 싱크를 눌러 시작';
      } else if (st.pausedAt) {
        info = '⏸ 일시정지 · ▶ 계속을 누르면 이어서 흘러가요 · 줄을 누르면 그 줄에서 멈춰 있어요';
      } else {
        const pos = (((st.pausedAt || Date.now()) - st.anchor) / 1000) * (st.rate || 1);
        const first = st.lines.find((l) => l.text && l.text !== '♪') || st.lines[0];
        info = pos < first.t
          ? `전주 · 첫 소절까지 ${(first.t - pos).toFixed(1)}초${st.estimated ? ' (추정)' : ` · 학습 지연 ${delay}초`}`
          : st.estimated
            ? `${fmt(pos)} · 추정 싱크${st.rate !== 1 ? ` · 속도 ×${st.rate.toFixed(2)}` : ''} · 어긋나면 지금 줄을 누르세요 (간격 두고 두 번 누르면 속도도 맞춤)`
            : st.learned
              ? `${fmt(pos)} · 내가 맞춘 싱크${st.adjusted ? ' · 고침 (곡이 끝나면 다시 기억)' : ''}`
              : `${fmt(pos)} · 학습 지연 ${delay}초 (${st.delayCount}곡)${st.adjusted ? ' · 보정됨' : ''}`;
      }
    } else {
      info = '직접 넘기기 · [다음 줄 ▶] / [◀ 이전 줄], 줄을 누르면 그 줄로';
    }
  }
  if (Date.now() > flashUntil) $('syncInfo').textContent = info;

  if (idx !== ui.activeIndex) {
    ui.activeIndex = idx;
    ui.lineEls.forEach((el, i) => {
      el.classList.toggle('active', i === idx);
      el.classList.toggle('past', i < idx);
    });
    const el = ui.lineEls[idx];
    if (el && ui.displayMode !== 'overlay' && ui.tab === 'lyrics') el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}
setInterval(tick, 100);

// ===== 검색 / 후보 =====
function openSearch(candidates = [], failed = false, target = ui.st?.current) {
  if (!target) return;
  const changed = !ui.searchTarget || String(ui.searchTarget.id) !== String(target.id);
  ui.searchTarget = { id: target.id, title: target.title, artist: target.artist };
  setTab('queue');
  const isCurrent = ui.st?.current && String(ui.st.current.id) === String(target.id);
  $('searchTarget').textContent = isCurrent
    ? `지금 곡: ${target.title} · ${target.artist}`
    : `미리 고르기: ${target.title} · ${target.artist} (고르면 그 곡이 시작될 때 바로 떠요)`;
  $('searchTarget').classList.add('on');
  $('searchClose').classList.remove('hidden');
  if (changed || !$('searchInput').value) {
    $('searchInput').value = `${splitArtist(target.artist)[0] || ''} ${cleanTitle(target.title)}`.trim();
  }
  renderCandidates(candidates, failed);
}

function closeSearch() {
  ui.searchTarget = null;
  $('searchTarget').textContent = searchHint();
  $('searchTarget').classList.remove('on');
  $('searchClose').classList.add('hidden');
  $('candidates').innerHTML = '';
  $('searchInput').value = '';
}

// 프리셋에 있는 곡은 검색 결과 맨 위에 (고르면 정해 둔 가사·번안으로 바로)
function renderPresetHits(hits) {
  const box = $('candidates');
  const frag = document.createDocumentFragment();
  const h = document.createElement('div');
  h.className = 'hint-dim ok';
  h.textContent = '프리셋에 있는 곡 (정해 둔 가사·번안이라 가장 확실해요)';
  frag.appendChild(h);
  for (const p of hits) {
    const b = document.createElement('button');
    b.className = 'cand preset';
    const t = document.createElement('div');
    t.textContent = `★ ${p.title}${p.artist ? ` — ${p.artist}` : ''}`;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = [p.lyrics ? `LRCLIB ${p.lyrics.trackName || ''}` : '', p.translation ? `번안: ${p.translation.title || p.translation.path}` : '', p.learnedTimes ? '맞춘 싱크' : ''].filter(Boolean).join(' · ');
    b.append(t, meta);
    if (canAddToSet()) t.prepend(addBtn(() => engine.cmd('setAdd', { preset: p })));
    b.addEventListener('click', async () => {
      closeSearch();
      setTab('lyrics');
      const r = await engine.cmd('playFree', { preset: p });
      if (r?.error) flashInfo(r.error);
    });
    frag.appendChild(b);
  }
  box.prepend(frag);
}

// ===== 노래책 이름 =====
// 사람마다 노래책 표기가 달라서 한 곡에 이름을 여러 개 붙일 수 있음.
// 송스튜디오 셋리스트 곡은 그 표기가 자동으로 붙고, 직접 검색한 곡은 여기서 적어 둠 → 프리셋 내보내기 때 모두 들어감
function renderNames(st) {
  const box = $('namesBox');
  const has = !!st.current && st.lines.length > 0;
  box.classList.toggle('hidden', !has);
  if (!has) return;
  const names = st.songNames || [];
  const key = JSON.stringify(names);
  if (ui.namesKey !== key) {
    ui.namesKey = key;
    const list = $('namesList');
    list.innerHTML = '';
    names.forEach((n, i) => {
      const c = document.createElement('span');
      c.className = 'name-chip';
      c.textContent = n.artist ? `${n.title} / ${n.artist}` : n.title;
      const x = document.createElement('button');
      x.textContent = '✕';
      x.title = '이 이름 빼기';
      x.addEventListener('click', () => engine.cmd('changeSongName', { removeIndex: i }));
      c.appendChild(x);
      list.appendChild(c);
    });
  }
  $('namesHint').textContent = names.length
    ? '프리셋을 내보내면 이 이름들로 다른 노래책·송스튜디오 셋리스트에서도 이 곡을 알아봐요'
    : st.free
      ? '노래책에 적힌 이름을 붙여 두면, 프리셋으로 나눴을 때 송스튜디오 셋리스트에서도 이 곡을 알아봐요'
      : '';
}
$('nameAddBtn').addEventListener('click', () => {
  const f = $('nameForm');
  f.classList.toggle('hidden');
  if (!f.classList.contains('hidden')) {
    if (!$('nameTitle').value && ui.lastQuery && !/^https?:/i.test(ui.lastQuery)) $('nameTitle').value = ui.lastQuery; // 방금 검색한 글자로 미리 채움
    $('nameTitle').focus();
    $('nameTitle').select();
  }
});
async function saveName() {
  const title = $('nameTitle').value.trim();
  if (!title) return $('nameTitle').focus();
  const r = await engine.cmd('changeSongName', { add: { title, artist: $('nameArtist').value.trim() } });
  if (r?.error) return flashInfo(r.error);
  $('nameTitle').value = '';
  $('nameArtist').value = '';
  $('nameForm').classList.add('hidden');
}
$('nameSave').addEventListener('click', saveName);
for (const id of ['nameTitle', 'nameArtist']) $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') saveName(); if (e.key === 'Escape') $('nameForm').classList.add('hidden'); });

function renderCandidates(list, failed = false) {
  const box = $('candidates');
  box.innerHTML = '';
  if (failed) {
    const h = document.createElement('div');
    h.className = 'hint';
    h.textContent = '한국어 번역 제목은 원제로 검색해 보세요 (예: クリスマスソング). 한 번 고르면 다음부터 자동이에요.';
    box.appendChild(h);
  }
  if (!list.length) {
    const d = document.createElement('div');
    d.className = 'meta';
    d.textContent = '후보 없음';
    box.appendChild(d);
    return;
  }
  const rec = recommendOf(list);
  for (const c of list) {
    const el = candEl(c);
    if (rec.weak.has(c)) el.classList.add('weak');
    if (c === rec.best) {
      el.classList.add('rec');
      const r = document.createElement('div');
      r.className = 'rec-why';
      r.textContent = `추천 · ${rec.why}`;
      el.prepend(r);
    }
    box.appendChild(el);
  }
}

// 후보 추천: 목록 순서(원제 일치 → 제목 일치 → 싱크)를 따르되, 라이브·짧은 버전 등 의심스러운 후보는 건너뜀
const WEAK_NAME = /live|ライブ|short|tv\s*size|tv\s*ver|off\s*vocal|instrumental|karaoke|inst\.?\b|remix|cover|カラオケ|アコースティック|acoustic/i;
function recommendOf(list) {
  const weak = new Set();
  const synced = (c) => c.synced ?? !!c.syncedLyrics;
  const anySynced = list.some(synced);
  const durs = list.filter(synced).map((c) => c.duration || 0).filter(Boolean).sort((a, b) => a - b);
  const mid = durs.length ? durs[Math.floor(durs.length / 2)] : 0;
  for (const c of list) {
    const name = `${c.trackName || c.name || ''} ${c.albumName || ''}`;
    if (c.instrumental || WEAK_NAME.test(name)) weak.add(c);
    else if (anySynced && !synced(c)) weak.add(c);
    else if (mid && c.duration && (c.duration < mid * 0.6 || c.duration > mid * 1.6)) weak.add(c);
  }
  if (list.length < 2) return { weak: new Set(), best: null, why: '' };
  const best = list.find((c) => !weak.has(c)) || null;
  if (!best) return { weak, best: null, why: '' };
  const q = compactQ(ui.lastQuery || '');
  const t = compactQ(best.trackName || best.name || '');
  const why = [
    q && t && (t.includes(q) || q.includes(t)) ? '제목 일치' : '',
    synced(best) ? '싱크 가사' : '일반 가사',
    best.duration ? fmt(best.duration) : '',
  ].filter(Boolean).join(' · ');
  return { weak, best, why };
}
const compactQ = (s) => String(s).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function candEl(c) {
  const b = document.createElement('button');
  b.className = 'cand';
  const title = document.createElement('div');
  title.textContent = `${c.trackName || c.name} — ${c.artistName}`;
  const synced = c.synced ?? !!c.syncedLyrics;
  if (String(c.id).startsWith('flo:')) {
    const s = document.createElement('span');
    s.className = 'badge';
    s.textContent = 'FLO';
    title.appendChild(s);
  }
  if (synced || c.instrumental) {
    const s = document.createElement('span');
    s.className = synced ? 'badge sync' : 'badge';
    s.textContent = synced ? '싱크' : '연주곡';
    title.appendChild(s);
  }
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = [c.albumName, c.duration ? fmt(c.duration) : ''].filter(Boolean).join(' · ');
  b.append(title, meta);
  if (canAddToSet()) title.prepend(addBtn(() => engine.cmd('setAdd', { cand: candPayload(c) })));
  b.addEventListener('click', () => pickCandidate(c));
  return b;
}

async function pickCandidate(c) {
  const cand0 = c.syncedLyrics !== undefined || c.plainLyrics !== undefined
    ? { id: c.id, trackName: c.trackName, artistName: c.artistName, duration: c.duration, instrumental: c.instrumental, syncedLyrics: c.syncedLyrics || null, plainLyrics: c.plainLyrics || null }
    : { id: c.id };
  // 송스튜디오 연결 안 했을 때: 고른 곡을 바로 띄움
  if (isFreeMode()) {
    closeSearch();
    setTab('lyrics');
    const r = await engine.cmd('playFree', { cand: cand0 });
    if (r?.error) flashInfo(r.error);
    return;
  }
  const song = ui.searchTarget || ui.st?.current;
  if (!song) return;
  const isCurrent = ui.st?.current && String(ui.st.current.id) === String(song.id);
  // 패널에서 직접 검색한 후보는 전체를, 엔진이 준 후보는 id만 보냄
  const cand = c.syncedLyrics !== undefined || c.plainLyrics !== undefined
    ? { id: c.id, trackName: c.trackName, artistName: c.artistName, duration: c.duration, instrumental: c.instrumental, syncedLyrics: c.syncedLyrics || null, plainLyrics: c.plainLyrics || null }
    : { id: c.id };
  closeSearch();
  await engine.cmd('pick', { song, cand });
  if (isCurrent) setTab('lyrics'); // 지금 곡을 골랐으면 가사 탭으로
}

async function onQueueClick(q) {
  if (q.status === 'finished') return;
  if (q.prep === 'searching') return flashInfo('아직 찾는 중이에요');
  const r = await engine.cmd('prepCandidates', { songId: q.id });
  openSearch(r?.candidates || [], r?.status === 'none' || r?.status === 'error', q);
  $('searchInput').focus();
}

// ===== 내 셋리스트 =====
/** 검색 결과를 셋리스트에 담을 수 있는 상황 (송스튜디오 연결 X, 특정 곡 가사 고르는 중 X) */
function canAddToSet() {
  return !ui.st?.running && !ui.searchTarget;
}
function candPayload(c) {
  return c.syncedLyrics !== undefined || c.plainLyrics !== undefined
    ? { id: c.id, trackName: c.trackName, artistName: c.artistName, albumName: c.albumName, duration: c.duration, instrumental: c.instrumental, syncedLyrics: c.syncedLyrics || null, plainLyrics: c.plainLyrics || null }
    : { id: c.id };
}
/** 후보 줄 안의 ＋ 버튼 (버튼 안에 버튼을 못 넣어서 span) */
function addBtn(onAdd) {
  const a = document.createElement('span');
  a.className = 'add';
  a.textContent = '＋';
  a.title = '내 셋리스트에 담기';
  a.addEventListener('click', async (e) => {
    e.stopPropagation();
    a.textContent = '✓';
    const r = await onAdd();
    if (r?.error) { a.textContent = '＋'; flashInfo(r.error); }
  });
  return a;
}

let lastSetKey = '';
let dragId = null;
function clearDrop() {
  for (const el of document.querySelectorAll('#mySetList .drop-before, #mySetList .drop-after')) el.classList.remove('drop-before', 'drop-after');
}
function renderMySet(st) {
  const set = st.mySet || { items: [], cur: -1 };
  // ⏭ 다음 곡: 지금 셋리스트 곡을 띄우고 있고 다음 곡이 있을 때
  const cur = set.items[set.cur];
  const playingSet = !st.running && cur && st.current && String(st.current.id) === String(cur.id);
  const nxt = playingSet ? set.items[set.cur + 1] : null;
  $('setNextBtn').classList.toggle('hidden', !nxt);
  if (nxt) $('setNextBtn').title = `다음 곡: ${nxt.title}`;

  const key = JSON.stringify([set, st.current?.id || '']);
  if (key === lastSetKey) return;
  lastSetKey = key;
  $('mySetCount').textContent = set.items.length ? `${set.items.length}곡` : '';
  $('mySetEmpty').classList.toggle('hidden', set.items.length > 0);
  $('mySetClear').classList.toggle('hidden', !set.items.length);
  const box = $('mySetList');
  box.innerHTML = '';
  set.items.forEach((q, i) => {
    const d = document.createElement('div');
    d.className = `q${i === set.cur ? ' cur' : ''}`;
    d.dataset.idx = i;
    // ⋮⋮ 손잡이를 잡았을 때만 끌 수 있게 (제목 클릭·버튼 클릭과 안 섞이게)
    const h = document.createElement('span');
    h.className = 'grip';
    h.textContent = '⋮⋮';
    h.title = '끌어서 순서 바꾸기';
    h.addEventListener('mousedown', () => { d.draggable = true; });
    d.addEventListener('dragstart', (e) => { dragId = q.id; d.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', q.id); });
    d.addEventListener('dragend', () => { d.draggable = false; dragId = null; d.classList.remove('dragging'); clearDrop(); });
    d.addEventListener('dragover', (e) => {
      if (!dragId) return;
      e.preventDefault();
      const r = d.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      clearDrop();
      d.classList.add(after ? 'drop-after' : 'drop-before');
    });
    d.addEventListener('drop', (e) => {
      e.preventDefault();
      if (!dragId) return;
      const after = d.classList.contains('drop-after');
      const from = set.items.findIndex((x) => x.id === dragId);
      let to = i + (after ? 1 : 0);
      if (from < to) to--;
      clearDrop();
      if (from >= 0 && from !== to) engine.cmd('setMoveTo', { id: dragId, to });
    });
    d.appendChild(h);
    const n = document.createElement('span');
    n.textContent = i === set.cur ? '▶' : String(i + 1).padStart(2, '0');
    const t = document.createElement('span');
    t.className = 'qt';
    t.textContent = `${q.title}${q.artist ? ` · ${q.artist}` : ''}`;
    t.title = t.textContent;
    d.append(n, t);
    if (q.prep && PREP_LABEL[q.prep]) {
      const b = document.createElement('span');
      b.className = `prep ${PREP_LABEL[q.prep][1]}`;
      b.textContent = PREP_LABEL[q.prep][0];
      d.appendChild(b);
    }
    const btn = (label, title, fn) => {
      const x = document.createElement('button');
      x.textContent = label;
      x.title = title;
      x.addEventListener('click', fn);
      d.appendChild(x);
    };
    btn('보기', '미리 찾아 둔 가사·번안 보기', () => openPreview(q, true));
    btn('▶', '이 곡 띄우기', () => playSetItem(q));
    btn('✕', '빼기', () => engine.cmd('setRemove', { id: q.id }));
    box.appendChild(d);
  });
}

async function playSetItem(q) {
  closePreview();
  setTab('lyrics');
  const r = await engine.cmd('setPlay', { id: q.id });
  if (r?.error) flashInfo(r.error);
}

$('setNextBtn').addEventListener('click', async () => {
  const r = await engine.cmd('setNext');
  if (r?.error) flashInfo(r.error);
});

// 비우기: 실수 방지로 두 번 눌러야 (브라우저 확인창은 안 씀)
let clearArmed = 0;
$('mySetClear').addEventListener('click', () => {
  if (Date.now() - clearArmed < 3000) {
    clearArmed = 0;
    $('mySetClear').textContent = '비우기';
    engine.cmd('setClear');
    return;
  }
  clearArmed = Date.now();
  $('mySetClear').textContent = '한 번 더';
  setTimeout(() => { if (clearArmed) { clearArmed = 0; $('mySetClear').textContent = '비우기'; } }, 3000);
});

// ===== 미리보기: 곡이 오기 전에 미리 찾아 둔 가사·번안 확인 =====
let pvSong = null;
async function openPreview(q, fromMySet = false) {
  pvSong = { id: q.id, title: q.title, artist: q.artist, fromMySet };
  $('pvTitle').textContent = `${q.title}${q.artist ? ` · ${q.artist}` : ''}`;
  $('pvMeta').textContent = '불러오는 중…';
  $('pvLines').innerHTML = '';
  $('pvPlay').classList.toggle('hidden', !fromMySet || !!ui.st?.running);
  $('previewSheet').classList.remove('hidden');
  const r = await engine.cmd('preview', { songId: q.id });
  if (!pvSong || pvSong.id !== q.id) return;
  if (!r?.lines?.length) {
    $('pvMeta').textContent = r?.status === 'searching' ? '아직 찾는 중이에요. 잠시 뒤 다시 열어 주세요'
      : r?.status === 'none' || r?.status === 'error' ? '가사를 못 찾았어요 · [가사 바꾸기]로 골라 주세요'
        : '아직 미리 찾기 전이에요 · 순서가 가까워지면 찾아 두거나, [가사 바꾸기]로 지금 골라도 돼요';
    return;
  }
  const trCount = r.lines.filter((l) => l.tr).length;
  $('pvMeta').textContent = [
    r.lyricsFrom ? `가사: ${r.lyricsFrom}${r.synced ? ' (싱크)' : ''}` : '',
    r.trFrom ? `번안: ${r.trFrom} · ${trCount}줄` : '번안 없음',
  ].filter(Boolean).join(' · ');
  const frag = document.createDocumentFragment();
  for (const l of r.lines) {
    if (!l.text && !l.tr) continue;
    const d = document.createElement('div');
    d.className = 'l';
    const o = document.createElement('div');
    o.textContent = l.text;
    d.appendChild(o);
    if (l.tr) {
      const t = document.createElement('div');
      t.className = 'tr';
      t.textContent = l.tr;
      d.appendChild(t);
    }
    frag.appendChild(d);
  }
  $('pvLines').appendChild(frag);
}
function closePreview() {
  pvSong = null;
  $('previewSheet').classList.add('hidden');
}
$('pvClose').addEventListener('click', closePreview);
$('pvFix').addEventListener('click', () => {
  if (!pvSong) return;
  const s = pvSong;
  closePreview();
  openSearch([], false, s); // 고르면 그 곡 가사로 저장 (지금 곡이면 바로 바뀜)
  $('searchInput').focus();
});
$('pvPlay').addEventListener('click', () => { if (pvSong) playSetItem(pvSong); });

function searchHint() {
  return ui.st?.running ? '셋리스트 곡을 누르면 그 곡 가사를 골라요 · 검색해서 지금 곡 가사를 바꿀 수도 있어요' : '노래를 검색해서 고르면 바로 가사를 띄워요 · 가사 페이지 주소를 넣어도 돼요';
}

/** 송스튜디오를 안 켰으면 "직접 검색 모드": 고른 곡을 바로 가사 탭에 띄움 */
function isFreeMode() {
  return !ui.st?.running && !ui.searchTarget;
}

/** 네이버 블로그 PC 주소 → 모바일 주소 (PC 주소는 본문이 안쪽 창에 있어 못 읽음. 권한도 모바일 주소로 받아야 함) */
function mobileBlog(t = '') {
  try {
    const u = new URL(t);
    if (!/^(www\.)?blog\.naver\.com$/i.test(u.hostname)) return t;
    const id = u.searchParams.get('blogId'), no = u.searchParams.get('logNo');
    if (id && no) return `https://m.blog.naver.com/${id}/${no}`;
    const m = u.pathname.match(/^\/([^/]+)\/(\d+)/);
    return m ? `https://m.blog.naver.com/${m[1]}/${m[2]}` : t;
  } catch { return t; }
}

async function doSearch() {
  const q = mobileBlog($('searchInput').value.trim());
  if (!q) return;
  ui.lastQuery = q;
  if (!ui.searchTarget && ui.st?.running && ui.st?.current) openSearch([], false, ui.st.current); // 대상 없이 검색하면 지금 곡 기준

  // 주소를 넣으면 그 페이지에서 가사·번안 가져오기
  // FLO · 보카로 가사 위키 · 나무위키는 바로, 그 외 사이트는 처음 한 번 읽기 권한을 물어봄
  const known = /vocaro\.wikidot\.com\/|namu\.wiki\/w\/|music-flo\.com\/detail\/track\/|lrclib\.net\/|youtube\.com\/(watch|shorts|live|embed)|youtu\.be\/|^(flo|lrclib)\s*[:：]?\s*\d+$/i.test(q);
  const isAddr = known || /^https?:\/\//i.test(q);
  if (isAddr) {
    const free = isFreeMode();
    const song = ui.searchTarget || ui.st?.current;
    if (!song && !free) return;
    if (!known) {
      let origin;
      try { origin = new URL(q).origin; } catch { $('candidates').textContent = '주소 형식이 이상해요'; return; }
      // 클릭/Enter 직후라야 크롬이 권한 창을 띄워줌 → 다른 await보다 먼저
      const ok = await chrome.permissions.request({ origins: [`${origin}/*`] }).catch(() => false);
      if (!ok) { $('candidates').textContent = `${origin} 읽기 권한이 없어서 못 가져왔어요`; return; }
    }
    $('candidates').textContent = '페이지에서 가사를 읽는 중…';
    if (free) {
      const r = await engine.cmd('playFree', { url: q });
      if (r?.ok) { closeSearch(); setTab('lyrics'); } else $('candidates').textContent = r?.error || '가져오지 못했어요';
      return;
    }
    const isCurrent = ui.st?.current && String(ui.st.current.id) === String(song.id);
    const r = await engine.cmd('pickUrl', { song, url: q });
    if (r?.ok) {
      closeSearch();
      if (isCurrent) setTab('lyrics');
    } else {
      $('candidates').textContent = r?.error || '가져오지 못했어요';
    }
    return;
  }
  $('candidates').textContent = '검색 중…';
  const seq = ++ui.searchSeq;
  try {
    const presetHits = isFreeMode() ? await engine.cmd('presetSearch', { q }).catch(() => []) : [];
    const { list, origTitles } = await smartSearch(q, ui.searchTarget);
    renderCandidates(list);
    if (presetHits?.length) renderPresetHits(presetHits);
    if (origTitles.length) {
      const h = document.createElement('div');
      h.className = 'hint-dim ok';
      h.textContent = `다음 검색으로 찾은 원제: ${origTitles.join(', ')} (이 제목 후보를 위에 보여줘요)`;
      $('candidates').prepend(h);
    }
    if (ui.namuSearch && /[가-힣]/.test(q)) namuSection(q, list, seq);
  } catch (e) {
    $('candidates').textContent = `검색 실패: ${e.message}`;
  }
}

// ===== 검색창 → 나무위키 검색 연동 (설정 "나무위키 검색 연동"으로 끌 수 있음) =====
async function namuSection(q, list, seq) {
  const box = $('candidates');
  const sec = document.createElement('div');
  sec.className = 'namu-sec';
  const h = document.createElement('div');
  h.className = 'hint-dim';
  h.textContent = '나무위키 문서 검색 중…';
  sec.appendChild(h);
  box.appendChild(sec);
  const r = await engine.cmd('namuSearch', { q }).catch((e) => ({ docs: [], origTitles: [], error: e.message }));
  if (seq !== ui.searchSeq || !sec.isConnected) return; // 그 사이 다른 검색을 했음
  const docs = r?.docs || [];
  if (!docs.length) {
    h.textContent = r?.error ? `나무위키 검색 실패 (${r.error})` : '나무위키 문서 없음';
  } else {
    h.className = 'hint-dim ok';
    h.textContent = '나무위키 문서 (고르면 문서의 원문·번역을 가사로 써요)';
    for (const d of docs) sec.appendChild(namuDocEl(d));
  }
  // 나무위키에서 찾은 원제로 LRCLIB를 한 번 더 검색 → 싱크 가사 후보 추가
  const origs = (r?.origTitles || []).filter(Boolean);
  if (!origs.length) return;
  const have = new Set(list.map((c) => String(c.id)));
  const extra = [];
  for (const t of origs) {
    const found = await searchByQuery(t).catch(() => []);
    for (const c of found) {
      if (have.has(String(c.id)) || !c.syncedLyrics) continue;
      have.add(String(c.id));
      extra.push(c);
    }
  }
  if (seq !== ui.searchSeq || !sec.isConnected || !extra.length) return;
  const h2 = document.createElement('div');
  h2.className = 'hint-dim ok';
  h2.textContent = `나무위키에서 찾은 원제 ${origs.join(', ')} 로 찾은 싱크 가사`;
  sec.appendChild(h2);
  for (const c of extra.slice(0, 5)) sec.appendChild(candEl(c));
}

function namuDocEl(d) {
  const url = `https://namu.wiki/w/${encodeURIComponent(d.title)}`;
  const b = document.createElement('button');
  b.className = 'cand';
  const title = document.createElement('div');
  title.textContent = d.title;
  const s = document.createElement('span');
  s.className = 'badge';
  s.textContent = '나무위키';
  title.appendChild(s);
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = d.snippet || '';
  b.append(title, meta);
  const noLyrics = (err = '') => /찾지 못했|원문\/번역/.test(err) ? `가사 칸이 없는 문서예요 (${d.title})` : err || '가져오지 못했어요';
  if (canAddToSet()) title.prepend(addBtn(async () => {
    const r = await engine.cmd('setAdd', { url, title: d.title });
    return r?.error ? { error: noLyrics(r.error) } : r;
  }));
  b.addEventListener('click', async () => {
    meta.textContent = '문서에서 가사를 읽는 중…';
    let r;
    const song = ui.searchTarget || ui.st?.current;
    const isCurrent = song && ui.st?.current && String(ui.st.current.id) === String(song.id);
    if (isFreeMode()) r = await engine.cmd('playFree', { url, query: d.title });
    else if (song) r = await engine.cmd('pickUrl', { song, url });
    else return;
    if (r?.ok) { closeSearch(); if (isFreeMode() || isCurrent) setTab('lyrics'); return; }
    meta.textContent = noLyrics(r?.error);
    meta.classList.add('warn');
  });
  return b;
}

function research() {
  const cur = ui.st?.current;
  if (!cur) return flashInfo('지금 부르는 곡이 없어요');
  openSearch([], false, cur);
  $('searchInput').focus();
}

// ===== 조작 =====
const usingClock = () => ui.st?.synced && ui.st?.mode === 'auto';

function startStop() {
  if (ui.st?.running) return engine.cmd('stop');
  hideStreamerList();
  const typed = $('slug').value.trim();
  // 검색에서 고른 스트리머 (입력칸 글자가 그대로일 때)
  if (ui.streamer && (typed === ui.streamer.name || typed === ui.streamer.slug)) {
    ui.failedShownFor = null;
    return engine.cmd('start', { slug: ui.streamer.slug, userId: ui.streamer.id, name: ui.streamer.name });
  }
  // 직접 입력한 주소/slug
  const slug = parseSlug(typed);
  if (!slug) return flashInfo('스트리머를 검색해서 골라 주세요');
  ui.streamer = null;
  store.set({ slug, streamer: null });
  ui.failedShownFor = null;
  engine.cmd('start', { slug });
}

// ===== 스트리머 검색 =====
let stTimer = null;
let stItems = [];
let stSel = -1;
let stSeq = 0;

function hideStreamerList() {
  $('streamerList').classList.add('hidden');
  stItems = [];
  stSel = -1;
}

function pickStreamer(s) {
  ui.streamer = { id: s.id, slug: s.slug, name: s.name };
  $('slug').value = s.name;
  store.set({ streamer: ui.streamer, slug: s.slug });
  hideStreamerList();
  flashInfo(`${s.name} (@${s.slug}) 선택 · [불러오기]를 눌러 주세요`);
}

function renderStreamerList(groups) {
  const box = $('streamerList');
  box.innerHTML = '';
  stItems = [];
  stSel = -1;
  let any = false;
  for (const g of groups) {
    if (!g.items.length) continue;
    any = true;
    const h = document.createElement('div');
    h.className = 'group';
    h.textContent = g.label;
    box.appendChild(h);
    for (const s of g.items) {
      const d = document.createElement('div');
      d.className = 'st-item';
      if (s.image) {
        const img = document.createElement('img');
        img.src = s.image;
        img.alt = '';
        img.referrerPolicy = 'no-referrer';
        d.appendChild(img);
      } else {
        const ph = document.createElement('div');
        ph.className = 'noimg';
        d.appendChild(ph);
      }
      const txt = document.createElement('div');
      txt.className = 'txt';
      const nm = document.createElement('div');
      nm.className = 'nm';
      nm.textContent = s.name;
      const sub = document.createElement('div');
      sub.className = 'sub';
      sub.textContent = `@${s.slug}${s.show ? ` · ${s.show}` : ''}`;
      txt.append(nm, sub);
      d.appendChild(txt);
      if (g.live) {
        const lv = document.createElement('span');
        lv.className = 'live';
        lv.textContent = '● LIVE';
        d.appendChild(lv);
      }
      d.addEventListener('mousedown', (e) => { e.preventDefault(); pickStreamer(s); });
      box.appendChild(d);
      stItems.push({ el: d, s });
    }
  }
  if (!any) {
    const em = document.createElement('div');
    em.className = 'empty';
    em.textContent = '찾는 스트리머가 없어요. 송스튜디오 주소(songstudio.live/@…)를 붙여넣어도 돼요';
    box.appendChild(em);
  }
  box.classList.remove('hidden');
}

function showStreamerHint(text) {
  const box = $('streamerList');
  box.innerHTML = '';
  const d = document.createElement('div');
  d.className = 'empty';
  d.textContent = text;
  box.appendChild(d);
  stItems = [];
  stSel = -1;
  box.classList.remove('hidden');
}

async function updateStreamerList() {
  const q = $('slug').value.trim();
  const seq = ++stSeq;
  if (/songstudio\.live\/@/i.test(q)) return hideStreamerList(); // 주소는 검색 안 함
  try {
    if (!q) {
      const live = await lineupNow().catch(() => []);
      if (seq !== stSeq) return;
      if (!live.length) return showStreamerHint('방송 이름을 입력하면 찾아드려요');
      renderStreamerList([{ label: '지금 라인업', items: live, live: true }]);
      return;
    }
    const [found, live] = await Promise.all([searchStreamers(q), lineupNow().catch(() => [])]);
    if (seq !== stSeq) return;
    const liveIds = new Set(live.map((s) => s.id));
    const liveHits = found.filter((s) => liveIds.has(s.id)).map((s) => ({ ...s, show: live.find((l) => l.id === s.id)?.show || '' }));
    renderStreamerList([
      { label: '지금 라인업', items: liveHits, live: true },
      { label: '스트리머', items: found.filter((s) => !liveIds.has(s.id)) },
    ]);
  } catch (e) {
    if (seq !== stSeq) return;
    showStreamerHint(`스트리머 검색이 안 됐어요${e?.message ? ` (${e.message})` : ''} · 송스튜디오 주소를 붙여넣어도 돼요`);
  }
}

$('slug').addEventListener('input', () => {
  ui.streamer = null; // 글자를 바꾸면 고른 스트리머 해제
  clearTimeout(stTimer);
  stTimer = setTimeout(updateStreamerList, 250);
});
$('slug').addEventListener('focus', () => { if (!ui.st?.running) updateStreamerList(); });
$('slug').addEventListener('blur', () => setTimeout(hideStreamerList, 150));
$('slug').addEventListener('keydown', (e) => {
  const open = !$('streamerList').classList.contains('hidden') && stItems.length;
  if (open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault();
    stSel = (stSel + (e.key === 'ArrowDown' ? 1 : -1) + stItems.length) % stItems.length;
    stItems.forEach((it, i) => it.el.classList.toggle('sel', i === stSel));
    stItems[stSel].el.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (e.key === 'Escape') return hideStreamerList();
  if (e.key === 'Enter') {
    if (open && stSel >= 0) return pickStreamer(stItems[stSel].s);
    if (open && stItems.length === 1) return pickStreamer(stItems[0].s);
    if (!ui.st?.running) startStop();
  }
});

$('runBtn').addEventListener('click', startStop);
function setSsOpen(open) {
  $('ssBox').classList.toggle('hidden', !open);
  $('ssGroup').classList.toggle('open', open);
  if (!open) hideStreamerList();
}
$('ssToggle').addEventListener('click', () => {
  const open = $('ssBox').classList.contains('hidden');
  setSsOpen(open);
  if (open && !ui.st?.running) $('slug').focus();
});
$('syncBtn').addEventListener('click', () => engine.cmd(ui.st?.anchor == null ? 'syncNow' : 'pauseToggle'));
$('endBtn').addEventListener('click', () => engine.cmd('endSong'));
$('restartBtn').addEventListener('click', () => engine.cmd('restartSync'));
$('earlierBtn').addEventListener('click', () => engine.cmd('nudge', { ms: NUDGE_MS }));
$('laterBtn').addEventListener('click', () => engine.cmd('nudge', { ms: -NUDGE_MS }));
$('modeAuto').addEventListener('click', () => engine.cmd('setMode', { mode: 'auto' }));
$('modeTap').addEventListener('click', () => engine.cmd('setMode', { mode: 'tap' }));
$('fontUp').addEventListener('click', () => setFont(ui.fontSize + 2));
$('fontDown').addEventListener('click', () => setFont(ui.fontSize - 2));
$('trBtn').addEventListener('click', () => setShowTr(!ui.showTr));
$('searchBtn').addEventListener('click', doSearch);
$('searchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
$('researchBtn').addEventListener('click', research);

// ===== 맞는 가사 주소로 바꾸기 (지금 곡) =====
const FIX_HINT = '곡 번호만 넣어도 돼요: flo:31147853 · lrclib:13117580 · 프리셋 곡이면 프리셋도 같이 고쳐져요';
function setFixHint(text = FIX_HINT, err = false) {
  $('fixHint').textContent = text;
  $('fixHint').classList.toggle('err', err);
}
function toggleFix(open = $('fixBox').classList.contains('hidden')) {
  if (open && !ui.st?.current) return flashInfo('지금 띄운 곡이 없어요');
  $('fixBox').classList.toggle('hidden', !open);
  setFixHint();
  if (open) { $('fixInput').value = ''; $('fixInput').focus(); }
}
async function applyFix() {
  const url = mobileBlog($('fixInput').value.trim());
  const song = ui.st?.current;
  if (!url || !song) return;
  const known = /vocaro\.wikidot\.com\/|namu\.wiki\/w\/|music-flo\.com\/detail\/track\/|lrclib\.net\/|youtube\.com\/(watch|shorts|live|embed)|youtu\.be\/|^(flo|lrclib)\s*[:：]?\s*\d+$/i.test(url);
  if (!known) {
    let origin;
    try { origin = new URL(url).origin; } catch { return setFixHint('주소 형식이 이상해요 (https://로 시작하는 주소나 flo:번호)', true); }
    // 클릭 직후라야 크롬이 권한 창을 띄워줌 → 다른 await보다 먼저
    const ok = await chrome.permissions.request({ origins: [`${origin}/*`] }).catch(() => false);
    if (!ok) return setFixHint(`${origin} 읽기 권한이 없어서 못 가져왔어요`, true);
  }
  setFixHint('가사를 가져오는 중…');
  $('fixApply').disabled = true;
  const r = await engine.cmd('pickUrl', { song: { id: song.id, title: song.title, artist: song.artist }, url }).catch((e) => ({ error: e.message }));
  $('fixApply').disabled = false;
  if (r?.ok) { toggleFix(false); setTab('lyrics'); } else setFixHint(r?.error || '가져오지 못했어요', true);
}
$('fixBtn').addEventListener('click', () => toggleFix());
$('fixCancel').addEventListener('click', () => toggleFix(false));
$('fixApply').addEventListener('click', applyFix);
$('fixInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyFix(); });
$('retryTrBtn').addEventListener('click', () => engine.cmd('retryTranslation'));
$('searchClose').addEventListener('click', closeSearch);

// 단축키 없음: 키보드는 검색창 같은 입력칸을 직접 눌렀을 때만 씀.
// 버튼을 누른 뒤에도 그 버튼이 포커스를 쥐고 있지 않게 (Space/Enter로 다시 눌리는 것 방지)
document.addEventListener('click', (e) => {
  const b = e.target.closest('button, summary, .line');
  if (b && typeof b.blur === 'function') b.blur();
}, true);

// ===== 설정 =====
function setKakaoStatus(text, kind = '') {
  const el = $('kakaoStatus');
  el.textContent = text;
  el.className = `hint-dim ${kind}`;
}
$('settingsBtn').addEventListener('click', () => $('settings').classList.toggle('hidden'));

// ===== 번안 찾기 기록 (문제 확인용, 기본은 숨김) =====
function setShowLog(on, save = true) {
  $('showLog').checked = on;
  $('namuLogBox').classList.toggle('hidden', !on);
  if (save) store.set({ showLog: on });
}
$('showLog').addEventListener('change', (e) => setShowLog(e.target.checked));

// ===== 나무위키 검색 연동 (기본 켬, 끄면 예전처럼 LRCLIB·FLO만) =====
function setNamuSearch(on, save = true) {
  ui.namuSearch = on;
  $('namuSearchOn').checked = on;
  if (save) store.set({ namuSearch: on });
}
$('namuSearchOn').addEventListener('change', (e) => setNamuSearch(e.target.checked));

// ===== 프리셋 =====
async function updatePresetStatus(extra = '') {
  const list = await loadPresets();
  $('presetStatus').textContent = `${extra ? `${extra} · ` : ''}프리셋 ${list.length}곡`;
  // 일반 사이트(가사 블로그 등)에서 가사를 읽는 곡이 있으면 그 사이트 읽기 권한이 필요
  const origins = urlOrigins(list);
  const missing = [];
  for (const o of origins) {
    const ok = await chrome.permissions.contains({ origins: [`${o}/*`] }).catch(() => false);
    if (!ok) missing.push(o);
  }
  ui.presetMissing = missing;
  $('presetPermRow').classList.toggle('hidden', !missing.length);
  if (missing.length) {
    const urlsOf = (e) => [e.translation?.source === 'url' ? e.translation.url : ''].filter(Boolean);
    const songs = list.filter((e) => urlsOf(e).some((u) => missing.some((o) => u.startsWith(o)))).length;
    $('presetPermInfo').textContent = `${songs}곡이 ${missing.map((o) => new URL(o).hostname).join(', ')}에서 번안을 읽어요`;
  }
}
$('presetPerm').addEventListener('click', async () => {
  const origins = (ui.presetMissing || []).map((o) => `${o}/*`);
  if (!origins.length) return;
  // 클릭 직후라야 크롬이 권한 창을 띄워줌 → 다른 await보다 먼저
  const ok = await chrome.permissions.request({ origins }).catch(() => false);
  updatePresetStatus(ok ? '사이트 읽기 허용됨' : '허용하지 않았어요 (그 곡들은 평소처럼 찾아요)');
});
$('presetImport').addEventListener('click', () => $('presetFile').click());
$('presetFile').addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (!f) return;
  try {
    const r = await importPresets(await f.text());
    updatePresetStatus(`가져옴: 새 곡 ${r.added} · 바뀐 곡 ${r.updated}${r.refreshed ? ` (저장본 ${r.refreshed}곡 새로 받음)` : ''}${r.keptMine ? ` · 내가 고친 ${r.keptMine}곡은 유지` : ''}`);
  } catch (err) {
    $('presetStatus').textContent = `못 가져왔어요: ${err.message}`;
  }
});
$('presetExport').addEventListener('click', async () => {
  const data = await exportPresets();
  if (!data.songs.length) return updatePresetStatus('내보낼 곡이 아직 없어요');
  const cnt = data._count;
  delete data._count;
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `songstudio-preset-${data.createdAt}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  updatePresetStatus(`${data.songs.length}곡 내보냄 (띄우거나 고친 곡 ${cnt.mine} · 프리셋 그대로 ${cnt.fromPresets})`);
});
$('presetClear').addEventListener('click', async () => {
  await clearPresets();
  updatePresetStatus('비웠어요');
});
updatePresetStatus();
$('kakaoSave').addEventListener('click', async () => {
  const key = $('kakaoKey').value.trim();
  await store.set({ kakaoKey: key });
  setKakaoStatus(key ? '저장했어요. [테스트]로 연결을 확인해 보세요.' : '키를 지웠어요. 기존 방식으로 찾아요.', key ? 'ok' : '');
});
$('kakaoTest').addEventListener('click', async () => {
  const key = $('kakaoKey').value.trim();
  if (!key) return setKakaoStatus('키를 먼저 입력해 주세요', 'error');
  setKakaoStatus('확인 중…');
  try {
    const r = await daumWebSearch('사리시노하라 나무위키', key, 3);
    setKakaoStatus(`연결 OK · 검색 결과 ${r.length}개 (${r[0]?.title || '-'})`, 'ok');
  } catch (e) {
    setKakaoStatus(`실패: ${e.message}`, 'error');
  }
});
for (const r of document.querySelectorAll('input[name="displayMode"]')) {
  r.addEventListener('change', () => { if (r.checked) setDisplayMode(r.value); });
}
$('overlayReset').addEventListener('click', async () => {
  await store.set({ overlayBox: null });
  flashInfo('오버레이 위치·크기를 초기화했어요');
});

// ===== 저장 현황 / 비우기 =====
async function updateStorageInfo() {
  try {
    const { count, bytes } = await storageStats();
    const size = bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)}MB` : `${Math.round(bytes / 1024)}KB`;
    $('storageInfo').textContent = `저장 ${count}곡 · ${size}`;
  } catch {
    $('storageInfo').textContent = '';
  }
}
$('clearCacheBtn').addEventListener('click', async () => {
  if (!confirm('저장된 가사와 직접 고른 매칭을 모두 지울까요?\n(스트리머·글자 크기·학습된 지연값은 유지돼요)')) return;
  const n = await clearAllMappings();
  flashInfo(`저장된 가사 ${n}곡을 지웠어요`);
  updateStorageInfo();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (Object.keys(changes).some((k) => k.startsWith('map:'))) updateStorageInfo();
  if (changes.displayMode) setDisplayMode(changes.displayMode.newValue || 'panel', false);
});
updateStorageInfo();

// 디버그용: 콘솔에서 현재 곡 매핑 지우기
window.__clearCurrentMapping = () => ui.st?.current && clearMapping(ui.st.current.id);

loadSettings();
