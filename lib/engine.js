// 엔진 (service worker에서 동작)
// 셋리스트 폴링 · 가사/번안 찾기 · 싱크 시계 · 미리 찾기 · 지연값 학습
// 화면(사이드패널, 오버레이)은 포트로 상태를 구독하고 명령만 보낸다
import { resolveUserId, fetchActivePerformance } from './songstudio.js';
import { toLyrics, estimateTimings, loadMapping, saveMapping } from './lyrics.js';
import { alignTranslations, namuLog, onNamuLog, namuSearchSongs } from './namu.js';
import { findLyrics, ensureTranslation, saveManualPick, pickFromUrl } from './resolver.js';
import { searchPresets, rememberSongName, editNames, namesOf, fixPresetFromRecord, findPreset, presetKeyOf } from './presets.js';

const POLL_MS = 1500;         // 공연 중 폴링 간격
const IDLE_POLL_MS = 10000;   // 공연 없을 때
const ERROR_POLL_MS = 5000;
const DEFAULT_DELAY_MS = 3000; // 곡 전환 감지 → MR 시작까지 기본 추정값
const MAX_DELAY_SAMPLES = 10;
const PREP_GAP_MS = 1500;     // 미리 찾기 곡 사이 쉬는 시간
const PREP_MAX = 3;           // 미리 찾는 곡 수
const TR_RETRY_MS = 3 * 24 * 3600 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// ===== 상태 =====
const S = {
  mySet: { items: [], cur: -1 }, // 내 셋리스트 (송스튜디오 없이 직접 만든 곡 목록)
  running: false,
  slug: '',
  userId: null,
  pollTimer: null,
  firstDetect: false,
  status: { text: '대기 중', kind: '' },
  perfTitle: '',
  queue: [],
  next: null,

  current: null,        // { id, title, artist }
  songChangedAt: 0,
  joinedMidway: false,
  loading: false,
  loadToken: 0,

  record: null,
  recordHow: '',
  trStatus: '',
  lines: [],            // [{ t?, text, tr? }]
  linesVersion: 0,
  synced: false,
  mode: 'auto',         // 'auto' | 'tap'
  anchor: null,         // 가사 0초 시각(ms)
  adjusted: false,
  tapIndex: -1,
  placeholder: '노래를 검색해서 고르면 가사가 떠요. 송스튜디오 공연을 불러오면 셋리스트를 따라가요.',
  failed: null,         // { candidates: [slim], note }

  delayMs: DEFAULT_DELAY_MS,
  delaySamples: [],
  flash: null,          // { text, at }
};

// id → { status: 'searching'|'ok'|'tr'|'none'|'error', candidates?: [full] }
const prep = new Map();
let prepRunning = false;

// 후보 원본 보관 (화면에는 가벼운 형태만 보내고, 고를 때 id로 찾음)
const candStore = new Map();
const slimCand = (c) => {
  candStore.set(String(c.id), c);
  return {
    id: c.id,
    trackName: c.trackName || c.name || '',
    artistName: c.artistName || '',
    albumName: c.albumName || '',
    duration: c.duration || 0,
    synced: !!c.syncedLyrics,
    instrumental: !!c.instrumental,
  };
};

// ===== 화면 연결 =====
const views = new Set();
let emitQueued = false;
onNamuLog(() => emit());

export function snapshot() {
  return {
    running: S.running,
    slug: S.slug,
    streamerName: S.streamerName || S.slug,
    status: S.status,
    perfTitle: S.perfTitle,
    current: S.current,
    next: S.next,
    joinedMidway: S.joinedMidway,
    loading: S.loading,
    lines: S.lines,
    linesVersion: S.linesVersion,
    synced: S.synced,
    mode: S.mode,
    anchor: S.anchor,
    tapIndex: S.tapIndex,
    adjusted: S.adjusted,
    delayMs: S.delayMs,
    delayCount: S.delaySamples.length,
    estimated: !!S.estimated,
    learned: !!S.learned,
    free: !!S.free,
    songNames: S.record ? namesOf(S.record) : [],
    hasTr: !!S.record?.namu,
    pausedAt: S.pausedAt || null,
    rate: S.rate || 1,
    duration: S.duration || 0,
    source: sourceText(),
    placeholder: S.placeholder,
    failed: S.failed,
    queue: S.queue.map((q) => ({
      id: q.id,
      title: q.title,
      artist: q.artist,
      status: q.status,
      prep: prep.get(String(q.id))?.status || null,
    })),
    mySet: {
      cur: S.mySet.cur,
      items: S.mySet.items.map((q) => ({ id: q.id, title: q.title, artist: q.artist, prep: prep.get(String(q.id))?.status || null })),
    },
    flash: S.flash,
    overlays: [...views].filter((p) => p.name === 'view:overlay').length,
    namuLog: namuLog.slice(-15),
    now: Date.now(),
  };
}

function emit() {
  if (emitQueued) return;
  emitQueued = true;
  queueMicrotask(() => {
    emitQueued = false;
    const snap = snapshot();
    for (const p of views) {
      try { p.postMessage({ type: 'state', state: snap }); } catch { views.delete(p); }
    }
  });
}

function flash(text) {
  S.flash = { text, at: Date.now() };
  emit();
}

function setStatus(text, kind = '') {
  if (S.status.text === text && S.status.kind === kind) return;
  S.status = { text, kind };
  emit();
}

function sourceText() {
  const rec = S.record;
  if (!rec) return '';
  const parts = [];
  if (rec.syncedLyrics || rec.plainLyrics) {
    const id = String(rec.id);
    const from = id.startsWith('flo:') ? 'FLO' : id.startsWith('web:') ? '웹 페이지' : id.startsWith('yt:') ? 'YouTube 설명란' : 'LRCLIB';
    parts.push(`${from} · ${rec.trackName} — ${rec.artistName}`);
  }
  if (S.estimated) {
    const d = S.duration ? `${Math.floor(S.duration / 60)}:${String(S.duration % 60).padStart(2, '0')}` : '';
    parts.push(d ? `추정 싱크 (곡 길이 ${d} 기준)` : '추정 싱크 (곡 길이 모름 · 4분 가정)');
  } else if (S.learned) {
    parts.push('내가 맞춘 싱크');
  } else {
    parts.push(S.synced ? '싱크 가사' : '싱크 없는 가사');
  }
  const site = { vocaro: '보카로 가사 위키', web: '웹 페이지', youtube: 'YouTube 설명란' }[rec.namu?.source] || '나무위키';
  if (rec.namu && S.trCoverage != null && S.trCoverage < 0.35) parts.push(`번안 안 맞음 (${site} ${rec.namu.title}) → [다른 번안 찾기]`);
  else if (rec.namu) parts.push(`${site} 번안 ✓ (${rec.namu.title}${S.trCoverage != null ? ` · ${Math.round(S.trCoverage * 100)}%` : ''})`);
  else if (S.trStatus) parts.push(S.trStatus);
  else if (rec.namuCheckedAt) parts.push('번안 없음');
  if (S.recordHow) parts.push(S.recordHow);
  return parts.join(' · ');
}

// ===== 서비스 워커 유지 =====
// 실행 중에는 20초마다 확장 API를 불러 워커가 잠들지 않게 함
let keepAlive = null;
function setKeepAlive(on) {
  if (on && !keepAlive) keepAlive = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 20000);
  if (!on && keepAlive) { clearInterval(keepAlive); keepAlive = null; }
}

// ===== 지연값 학습 =====
async function loadDelay(userId) {
  const key = `delay:${userId}`;
  const got = (await chrome.storage.local.get(key))[key];
  S.delaySamples = Array.isArray(got) ? got : [];
  S.delayMs = S.delaySamples.length ? median(S.delaySamples) : DEFAULT_DELAY_MS;
}

function commitDelaySample() {
  if (!S.current || !S.synced || S.estimated || S.learned || S.pauseUsed || !S.adjusted || S.joinedMidway || S.anchor == null) return;
  S.adjusted = false;
  const sample = S.anchor - S.songChangedAt;
  if (sample < 0 || sample > 60000) return;
  S.delaySamples = [...S.delaySamples, Math.round(sample)].slice(-MAX_DELAY_SAMPLES);
  S.delayMs = median(S.delaySamples);
  chrome.storage.local.set({ [`delay:${S.userId}`]: S.delaySamples }).catch(() => {});
}

// ===== 싱크 학습 =====
// 진짜 싱크 가사가 없는 곡: 직접 넘기기(탭)나 줄 클릭으로 맞춘 타이밍을 곡이 끝날 때 저장
// 다음에 같은 곡이 나오면 "내가 맞춘 싱크"로 자동 흘려줌
function markLine(i) {
  if (!S.current || S.joinedMidway || S.realSynced || i < 0) return;
  if (!S.marks) S.marks = new Map();
  S.marks.set(i, Date.now());
}

function textIdx() {
  const out = [];
  S.lines.forEach((l, i) => { if (l.text && l.text !== '♪' && l.text !== '(연주곡)') out.push(i); });
  return out;
}

/** 곡 시작 기준(초) 줄별 시각 계산. 못 하면 null */
function learnedTimesNow() {
  if (!S.current || !S.record || S.realSynced || S.joinedMidway || !S.lines.length) return null;
  const base = S.songChangedAt + S.delayMs; // 다음에 이 곡을 틀 때 쓰는 기준점과 같음
  const idx = textIdx();
  if (idx.length < 4) return null;

  // 1) 탭/클릭 기록이 가사 줄의 절반 이상이면 그걸로
  const marks = [...(S.marks || new Map())]
    .filter(([i]) => S.lines[i])
    .sort((a, b) => a[0] - b[0]);
  const good = [];
  for (const [i, at] of marks) {
    const t = (at - base) / 1000;
    if (!good.length || t > good[good.length - 1][1] + 0.3) good.push([i, t]); // 순서가 맞는 것만
  }
  const coveredText = good.filter(([i]) => idx.includes(i)).length;
  if (coveredText >= idx.length * 0.5 && good.length >= 4) {
    const times = new Array(S.lines.length).fill(null);
    for (const [i, t] of good) times[i] = t;
    // 사이 줄은 앞뒤 기록 사이를 줄 수 비례로 채움
    for (let k = 0; k < good.length - 1; k++) {
      const [a, ta] = good[k];
      const [b, tb] = good[k + 1];
      for (let i = a + 1; i < b; i++) times[i] = ta + ((tb - ta) * (i - a)) / (b - a);
    }
    const [f, tf] = good[0];
    const [l, tl] = good[good.length - 1];
    const step = Math.max(1.5, Math.min(5, (tl - tf) / Math.max(1, l - f)));
    for (let i = f - 1; i >= 0; i--) times[i] = Math.max(0, tf - step * (f - i));
    for (let i = l + 1; i < times.length; i++) times[i] = tl + step * (i - l);
    return times.map((t) => Math.round(t * 100) / 100);
  }

  // 2) 자동 흐름(추정·학습 싱크)에서 줄을 눌러 맞췄으면, 맞춘 기준점·속도로 다시 계산
  if (S.adjusted && !S.pauseUsed && S.anchor != null && S.lines.every((l) => l.t != null)) {
    const off = (S.anchor - base) / 1000;
    const rate = S.rate || 1;
    return S.lines.map((l) => Math.round(Math.max(0, off + l.t / rate) * 100) / 100);
  }
  return null;
}

async function commitLearned() {
  const times = learnedTimesNow();
  const song = S.current;
  const recId = S.record ? String(S.record.id) : null; // await 전에 잡아 둠 (곡이 바뀌면 S가 초기화됨)
  S.marks = null;
  if (!times || !song) return;
  try {
    const cur = await loadMapping(song.id);
    if (!cur || String(cur.id) !== recId) return; // 그새 다른 가사로 바뀜
    const saved = await saveMapping(song.id, { ...cur, learnedTimes: times, learnedAt: Date.now() }, cur.auto);
    flash(`"${song.title}" 싱크를 기억했어요 · 다음부터 자동으로 흘러가요`);
    if (cur.presetKey) {
      await afterUserFix(song, cur, saved);
      if (fixNote) flash(`"${song.title}" 싱크를 기억했어요${fixNote}`);
    }
  } catch {}
}

// ===== 시작 / 정지 =====
export async function start(slug, { resume = false, userId = null, name = '' } = {}) {
  if (!slug && !userId) return setStatus('스트리머를 입력해 주세요', 'warn');
  if (S.running) stop({ keepSession: true });
  S.slug = slug;
  S.streamerName = name || slug;
  if (userId) {
    S.userId = userId; // 검색에서 고른 스트리머는 바로
  } else {
    setStatus('스트리머 조회 중…');
    try {
      S.userId = await resolveUserId(slug);
    } catch (e) {
      return setStatus(e.message, 'error');
    }
  }
  await loadDelay(S.userId);
  S.running = true;
  S.current = null;
  S.firstDetect = true;
  prep.clear();
  setKeepAlive(true);
  await chrome.storage.session.set({ engineRun: { slug, userId: S.userId, name: S.streamerName } }).catch(() => {});
  if (resume) flash('다시 연결됐어요');
  emit();
  poll();
}

export function stop({ keepSession = false } = {}) {
  commitDelaySample();
  commitLearned();
  S.running = false;
  clearTimeout(S.pollTimer);
  setKeepAlive(false);
  if (!keepSession) chrome.storage.session.remove('engineRun').catch(() => {});
  setStatus('정지됨');
  setPrep(); // 내 셋리스트 미리 찾기 다시
  emit();
}

/** 서비스 워커가 다시 켜졌을 때, 실행 중이던 상태 복구 */
export async function resumeIfNeeded() {
  const { engineRun } = await chrome.storage.session.get('engineRun').catch(() => ({}));
  if (!engineRun || S.running) return;
  if (typeof engineRun === 'string') start(engineRun, { resume: true }); // 예전 형식
  else start(engineRun.slug, { resume: true, userId: engineRun.userId, name: engineRun.name });
}

// ===== 폴링 =====
async function poll() {
  if (!S.running) return;
  let next = POLL_MS;
  try {
    const perf = await fetchActivePerformance(S.userId);
    if (!perf || perf.performanceStatus !== 'inprogress') {
      setStatus('진행 중인 공연이 없어요 · 10초마다 확인 중', 'warn');
      if (S.queue.length) { S.queue = []; emit(); }
      next = IDLE_POLL_MS;
    } else {
      handlePerformance(perf);
    }
  } catch (e) {
    setStatus(`조회 실패: ${e.message} · 재시도 중`, 'error');
    next = ERROR_POLL_MS;
  }
  if (S.running) S.pollTimer = setTimeout(poll, next);
}

function sameQueue(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].status !== b[i].status) return false;
  }
  return true;
}

function handlePerformance(perf) {
  const queue = Array.isArray(perf.queue) ? perf.queue : [];
  if (!sameQueue(queue, S.queue)) { S.queue = queue; emit(); }
  S.perfTitle = perf.title || '공연';

  const idx = queue.findIndex((q) => q.status === 'playing');
  let playing = idx >= 0 ? queue[idx] : null;
  if (!playing && perf.currentSong?.title) {
    playing = { ...perf.currentSong, id: `${perf.currentSong.artist}|${perf.currentSong.title}` };
  }
  const nextSong = queue.slice(idx + 1).find((q) => q.status === 'waiting') || null;
  const nextKey = nextSong ? String(nextSong.id) : null;
  if ((S.next ? String(S.next.id) : null) !== nextKey) {
    S.next = nextSong ? { id: nextSong.id, title: nextSong.title, artist: nextSong.artist } : null;
    emit();
  }

  if (!playing) {
    setStatus(`${S.perfTitle} · 다음 곡 대기 중`, 'ok');
    S.firstDetect = false;
    return;
  }
  setStatus(`${S.perfTitle} · 공연 중`, 'ok');

  if (!S.current || String(S.current.id) !== String(playing.id)) {
    onSongChange({ id: playing.id, title: playing.title, artist: playing.artist }, S.firstDetect);
  }
  S.firstDetect = false;

  S.prepTargets = queue.slice(idx + 1).filter((q) => q.status === 'waiting').slice(0, PREP_MAX);
  runPrefetch();
}

// ===== 미리 찾기 =====
async function runPrefetch() {
  if (prepRunning) return;
  prepRunning = true;
  try {
    while (S.running || S.mySet.items.length) {
      while (S.loading) await sleep(500); // 지금 곡 찾는 중이면 양보
      const next = (S.prepTargets || []).find((q) => !prep.has(String(q.id)));
      if (!next) break;
      const key = String(next.id);
      prep.set(key, { status: 'searching' });
      emit();
      try {
        const res = await findLyrics(next);
        let rec = res.record;
        if (rec) rec = (await ensureTranslation(next, rec).catch(() => rec)) || rec;
        prep.set(key, { status: rec ? (rec.namu ? 'tr' : 'ok') : 'none', candidates: res.candidates || [], note: res.note || '' });
      } catch {
        prep.set(key, { status: 'error', candidates: [] });
      }
      emit();
      await sleep(PREP_GAP_MS);
    }
  } finally {
    prepRunning = false;
  }
}

// ===== 곡 전환 =====
/** 곡이 바뀔 때 상태 초기화 (셋리스트 곡 / 직접 검색 곡 공통) */
function resetSong(song, joinedMidway) {
  commitDelaySample();
  commitLearned();
  S.free = false;
  S.pausedAt = null;
  S.pauseUsed = false;
  S.learned = false;
  S.realSynced = false;
  S.current = song;
  S.songChangedAt = Date.now();
  S.joinedMidway = joinedMidway;
  S.anchor = null;
  S.adjusted = false;
  S.tapIndex = -1;
  S.lines = [];
  S.linesVersion++;
  S.synced = false;
  S.estimated = false;
  S.rate = 1;
  S.lastClick = null;
  S.duration = 0;
  S.record = null;
  S.recordHow = '';
  S.trStatus = '';
  S.failed = null;
  S.placeholder = '가사 찾는 중…';
  emit();
}

async function onSongChange(song, joinedMidway) {
  resetSong(song, joinedMidway);
  const token = ++S.loadToken;
  let res;
  const pre = prep.get(String(song.id));
  if (pre?.status === 'none') {
    res = { record: null, candidates: pre.candidates || [], note: pre.note || '' }; // 미리 찾아봤는데 없던 곡
  } else {
    S.loading = true;
    try {
      res = await findLyrics(song);
    } catch (e) {
      res = { record: null, candidates: [], error: e };
    } finally {
      S.loading = false;
    }
  }
  if (token !== S.loadToken) return;

  if (res.record) {
    const how = res.fromCache ? '저장됨'
      : res.via === 'vocaro' ? '자동 매칭(보카로 가사 위키)'
      : res.via === 'flo' ? '자동 매칭(FLO)'
      : res.via === 'preset' ? '프리셋'
      : res.via === 'daum' ? '자동 매칭(다음 검색)' : '자동 매칭';
    applyRecord(res.record, how);
    attachTranslation(song, res.record, token);
  } else {
    S.placeholder = res.error
      ? `가사 검색 실패: ${res.error.message}`
      : `자동으로 못 찾았어요. 후보에서 고르거나 원제로 검색해 주세요.${res.note ? `\n(${res.note})` : ''}`;
    S.failed = { candidates: (res.candidates || []).map(slimCand), note: res.note || '' };
    emit();
  }
}

function applyRecord(rec, how, keepPosition = false) {
  const lyr = toLyrics(rec, alignTranslations);
  if (!lyr) {
    S.placeholder = '가사 내용이 비어 있어요. 다른 후보를 골라 주세요.';
    S.failed = { candidates: [], note: '' };
    emit();
    return;
  }
  const prevTap = S.tapIndex;
  S.record = rec;
  S.recordHow = how;
  S.trStatus = '';
  // 싱크 없는 가사 → 곡 길이 기준 추정 타이밍으로 자동 흘려주기
  const hasText = lyr.lines.some((l) => l.text && l.text !== '(연주곡)');
  S.realSynced = lyr.synced;
  S.learned = false;
  if (!lyr.synced && hasText && Array.isArray(rec.learnedTimes) && rec.learnedTimes.length === lyr.lines.length) {
    lyr.lines = lyr.lines.map((l, i) => ({ ...l, t: rec.learnedTimes[i] })); // 내가 맞춘 싱크
    lyr.synced = true;
    S.learned = true;
  }
  S.estimated = !lyr.synced && hasText;
  S.duration = rec.duration || 0;
  if (S.estimated) {
    lyr.lines = estimateTimings(lyr.lines, S.duration);
    lyr.synced = true;
  }
  if (!keepPosition) { S.rate = 1; S.lastClick = null; S.marks = null; }
  S.lines = lyr.lines;
  S.linesVersion++;
  S.synced = lyr.synced;
  // 번안이 실제로 얼마나 붙었는지 (안 맞는 문서에서 온 번안이면 0%에 가까움)
  const real = lyr.lines.filter((l) => l.text && l.text !== '♪');
  S.trCoverage = rec.namu && real.length ? real.filter((l) => l.tr).length / real.length : null;
  S.failed = null;
  S.placeholder = '';
  S.tapIndex = keepPosition ? Math.min(prevTap, lyr.lines.length - 1) : -1;
  if (S.synced && !S.joinedMidway && S.anchor == null) S.anchor = S.songChangedAt + S.delayMs;
  emit();
  if (S.current) {
    const song = S.current;
    rememberSongName(song, rec).then((saved) => {
      if (saved && S.current === song && S.record && String(S.record.id) === String(saved.id)) { S.record = { ...S.record, names: saved.names }; emit(); }
    }).catch(() => {});
  }
}

async function attachTranslation(song, record, token, force = false) {
  if (record.namu && !force) return;
  if (!force && record.namuCheckedAt && Date.now() - record.namuCheckedAt < TR_RETRY_MS) return;
  S.trStatus = '번안 찾는 중…';
  emit();
  try {
    const updated = await ensureTranslation(song, record, { force });
    if (token !== S.loadToken) return;
    // 찾는 동안 사용자가 다른 가사를 골랐으면, 지금 가사에 번안만 얹음 (예전 가사로 되돌리지 않음)
    const sameRecord = S.record && updated && String(S.record.id) === String(updated.id);
    if (!sameRecord && S.record && String(S.record.id) !== String(record.id)) {
      if (updated?.namu && !S.record.namu) applyRecord({ ...S.record, namu: updated.namu, namuCheckedAt: updated.namuCheckedAt }, S.recordHow, true);
      return;
    }
    if (updated?.namu) applyRecord(updated, S.recordHow, true);
    else { S.trStatus = ''; if (updated) S.record = updated; emit(); }
  } catch (e) {
    if (token !== S.loadToken) return;
    if (S.record && String(S.record.id) !== String(record.id)) return;
    S.trStatus = `번안 실패: ${e.message}`;
    emit();
  }
}

// ===== 싱크 조작 =====
const usingClock = () => S.synced && S.mode === 'auto';

function firstLyricIndex() {
  const i = S.lines.findIndex((l) => l.text && l.text !== '♪');
  return i >= 0 ? i : 0;
}

function indexByTime(pos) {
  const L = S.lines;
  let lo = 0, hi = L.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (L[mid].t <= pos) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function activeIndex() {
  if (usingClock()) return S.anchor == null ? -1 : indexByTime((((S.pausedAt || Date.now()) - S.anchor) / 1000) * (S.rate || 1));
  return S.tapIndex;
}

/**
 * 이 줄을 지금 부르는 중으로 맞춤
 * 추정 싱크일 때: 3초 이상 간격을 두고 다른 줄을 또 누르면, 두 번의 누름 사이 진행으로 흐르는 속도도 맞춤
 */
function syncToLine(i) {
  const ln = S.lines[i];
  if (ln?.t == null) return;
  const now = Date.now();
  if (S.pausedAt) {
    // 멈춘 상태: 그 줄에서 멈춰 있게 (계속을 누르면 거기서부터)
    S.anchor = S.pausedAt - (ln.t / (S.rate || 1)) * 1000;
    S.adjusted = true;
    emit();
    return;
  }
  if (S.estimated && S.lastClick && S.lastClick.i !== i && now - S.lastClick.at > 3000) {
    const dl = ln.t - S.lines[S.lastClick.i].t; // 추정 시간상 두 줄 사이
    const dt = (now - S.lastClick.at) / 1000;  // 실제로 걸린 시간
    if (dl > 0) {
      S.rate = Math.max(0.5, Math.min(2, dl / dt));
      flash(`흐르는 속도 맞춤 ×${S.rate.toFixed(2)}`);
    }
  }
  S.lastClick = { i, at: now };
  S.anchor = now - (ln.t / (S.rate || 1)) * 1000;
  S.adjusted = true;
  emit();
}

/** 일시정지 / 계속 (자동으로 흐르는 중일 때) */
function pauseToggle() {
  if (!S.lines.length || !usingClock() || S.anchor == null) return flash('가사가 흐르는 중일 때만 멈출 수 있어요');
  if (S.pausedAt) {
    S.anchor += Date.now() - S.pausedAt;
    S.pausedAt = null;
    flash('계속');
  } else {
    S.pausedAt = Date.now();
    S.pauseUsed = true;
    flash('일시정지 · ▶ 계속을 누르면 이어서 흘러가요');
  }
  emit();
}

/** 처음부터 다시: 지금 이 순간을 곡 시작(0초)으로. 직접 넘기기 모드면 첫 줄 전으로 */
function restartSync() {
  if (!S.lines.length) return;
  S.pausedAt = null;
  S.lastClick = null;
  S.tapIndex = -1;
  if (usingClock()) {
    S.anchor = Date.now();
    S.adjusted = true;
    flash('처음부터 다시 · 전주부터 흘러가요 (어긋나면 줄을 누르세요)');
  } else {
    flash('처음부터 다시');
  }
  emit();
}

/** 지금 곡의 노래책 이름 추가/삭제 (프리셋 내보내기 때 이 이름들로 알아봄) */
async function changeSongName({ add = null, removeIndex = -1 } = {}) {
  if (!S.current || !S.record) return { error: '곡을 먼저 띄워 주세요' };
  const saved = await editNames(S.current.id, S.record.id, (names) => {
    if (add?.title) {
      const t = String(add.title).trim(), a = String(add.artist || '').trim();
      if (t && !names.some((n) => n.title === t && n.artist === a)) return [...names, { title: t, artist: a }];
      return names;
    }
    return names.filter((_, i) => i !== removeIndex);
  });
  if (!saved) return { error: '저장된 곡이 아니라 이름을 붙일 수 없어요' };
  S.record = { ...S.record, names: saved.names, songTitle: '', songArtist: '' };
  emit();
  return { ok: true };
}

/** 지금 띄운 가사 끝내기 (송스튜디오 연결 중이면 연결도 정지) */
function endSong() {
  if (S.running) stop();
  commitDelaySample();
  commitLearned();
  S.loadToken++;
  S.current = null;
  S.free = false;
  S.pausedAt = null;
  S.anchor = null;
  S.lines = [];
  S.linesVersion++;
  S.synced = false;
  S.estimated = false;
  S.learned = false;
  S.record = null;
  S.recordHow = '';
  S.trStatus = '';
  S.failed = null;
  S.tapIndex = -1;
  S.placeholder = '노래를 검색해서 고르면 가사가 떠요. 송스튜디오 공연을 불러오면 셋리스트를 따라가요.';
  emit();
}

function syncNow() {
  if (!S.lines.length) return;
  if (!usingClock()) return tapNext();
  syncToLine(firstLyricIndex());
}

function nudge(ms) {
  if (!usingClock()) return ms > 0 ? tapNext() : tapPrev();
  if (S.anchor == null) return flash('먼저 ▶ 싱크를 누르거나 지금 부르는 줄을 눌러 주세요');
  S.anchor -= ms; // anchor가 앞당겨지면 가사가 앞서감
  S.adjusted = true;
  emit();
}

function tapNext() {
  if (!S.lines.length) return;
  let i = S.tapIndex + 1;
  while (i < S.lines.length - 1 && !S.lines[i].text) i++;
  S.tapIndex = Math.min(i, S.lines.length - 1);
  markLine(S.tapIndex);
  emit();
}

function tapPrev() {
  let i = S.tapIndex - 1;
  while (i > 0 && !S.lines[i].text) i--;
  S.tapIndex = Math.max(i, -1);
  emit();
}

function lineClick(i) {
  if (usingClock()) syncToLine(i);
  else { S.tapIndex = i; markLine(i); emit(); }
}

function setMode(mode) {
  if (mode === 'auto' && S.lines.length && !S.synced) {
    return flash('이 곡은 싱크 가사가 없어서 직접 넘기기만 돼요');
  }
  if (mode === S.mode) return;
  const cur = activeIndex();
  if (S.pausedAt) { S.anchor += Date.now() - S.pausedAt; S.pausedAt = null; }
  S.mode = mode;
  if (S.mode === 'tap') S.tapIndex = Math.max(cur, -1); // 지금 줄에서 이어서 직접 넘기기
  emit();
}

function toggleMode() {
  const effective = S.synced && S.mode === 'auto' ? 'auto' : 'tap';
  setMode(effective === 'auto' ? 'tap' : 'auto');
}

// ===== 사용자가 고친 결과 마무리 =====
/**
 * 직접 고르기 · 주소로 바꾸기 · 싱크 따기 뒤에:
 *  - 저장본에 노래책 이름·프리셋 출처를 되살리고 "사용자가 고침"으로 표시
 *  - 프리셋 곡이면 프리셋 목록의 그 곡도 고친 내용으로 바꿈
 */
let fixNote = '';
async function afterUserFix(song, prev, rec) {
  if (!song || !rec) return rec;
  let presetKey = rec.presetKey || prev?.presetKey || '';
  if (!presetKey) {
    const e = await findPreset(song).catch(() => null);
    if (e) presetKey = presetKeyOf(e);
  }
  const names = rec.names?.length ? rec.names : prev?.names || [];
  const fixed = await saveMapping(song.id, {
    ...rec,
    names,
    songTitle: rec.songTitle || prev?.songTitle || '',
    songArtist: rec.songArtist || prev?.songArtist || '',
    aliases: rec.aliases || prev?.aliases || null,
    presetKey,
    fromPreset: false,
  }, false);
  if (presetKey) {
    const e = await fixPresetFromRecord(song, fixed).catch(() => null);
    fixNote = e ? ' · 프리셋도 고쳤어요' : '';
  } else fixNote = '';
  return fixed;
}

// ===== 가사 직접 고르기 =====
/** song: { id, title, artist }, cand: LRCLIB 후보(전체) 또는 { id }만 (엔진이 보관한 후보) */
async function pick(song, cand) {
  if (!song) return;
  const full = cand?.syncedLyrics !== undefined || cand?.plainLyrics !== undefined ? cand : candStore.get(String(cand?.id));
  if (!full) return flash('후보 정보를 찾지 못했어요. 다시 검색해 주세요');
  const prev = await loadMapping(song.id).catch(() => null);
  const rec = await afterUserFix(song, prev, await saveManualPick(song.id, full));
  const isCurrent = S.current && String(S.current.id) === String(song.id);
  if (isCurrent) {
    S.anchor = S.joinedMidway ? null : S.songChangedAt + S.delayMs;
    applyRecord(rec, '직접 선택');
    attachTranslation(song, rec, S.loadToken);
    if (fixNote) flash(`가사를 바꿨어요${fixNote}`);
    return;
  }
  const key = String(song.id);
  prep.set(key, { status: 'ok', candidates: [] });
  flash(`"${song.title}" 가사를 골라뒀어요${fixNote}`);
  try {
    const upd = await ensureTranslation(song, rec);
    prep.set(key, { status: upd?.namu ? 'tr' : 'ok', candidates: [] });
  } catch { /* 번안 없이 */ }
  emit();
}

/** 주소로 가사 지정 */
async function pickUrl(song, url) {
  if (!song) return { error: '곡을 먼저 골라 주세요' };
  flash('페이지에서 가사를 읽는 중…');
  const prev = await loadMapping(song.id).catch(() => null);
  const res = await pickFromUrl(song, url);
  if (res.error) { flash(res.error); return res; }
  res.record = await afterUserFix(song, prev, res.record);
  const isCurrent = S.current && String(S.current.id) === String(song.id);
  if (isCurrent) {
    if (S.anchor == null && !S.joinedMidway) S.anchor = S.songChangedAt + S.delayMs;
    applyRecord(res.record, res.how);
  } else {
    prep.set(String(song.id), { status: res.record.namu ? 'tr' : 'ok', candidates: [] });
    emit();
  }
  flash(`"${song.title}" ${res.how}${fixNote}`);
  return { ok: true, how: res.how };
}

/** 대기 곡의 미리 찾기 후보 (화면에서 셋리스트 곡을 눌렀을 때) */
function prepCandidates(songId) {
  const p = prep.get(String(songId));
  return { status: p?.status || null, candidates: (p?.candidates || []).map(slimCand), note: p?.note || '' };
}

// ===== 직접 검색해서 띄우기 (송스튜디오 없이) =====
// 검색 후보나 가사 페이지 주소로 곡 하나를 바로 띄움. 시작 시점을 모르니 ▶ 싱크 / 첫 줄 클릭으로 시작
async function playFree({ cand = null, url = '', query = '', preset = null } = {}) {
  if (S.running) return { error: '송스튜디오 연결 중에는 셋리스트 곡 기준으로 골라요. [정지] 후에 써 주세요' };
  if (preset) {
    // 프리셋 곡: 프리셋 기준 곡으로 띄움 (저장돼 있으면 저장본, 없으면 프리셋대로 받아옴)
    const song = { id: `preset:${preset.title}|${preset.artist || ''}`, title: preset.title, artist: preset.artist || '' };
    resetSong(song, true);
    S.free = true;
    S.placeholder = '프리셋 가사 불러오는 중…';
    emit();
    const token = ++S.loadToken;
    const res = await findLyrics(song).catch((e) => ({ record: null, error: e }));
    if (token !== S.loadToken) return { ok: false };
    if (!res.record) { S.placeholder = '프리셋 가사를 못 불러왔어요'; emit(); return { error: S.placeholder }; }
    applyRecord(res.record, res.fromCache ? '저장됨' : '프리셋');
    attachTranslation(song, res.record, token);
    return { ok: true };
  }
  let full = null;
  if (cand) {
    full = cand.syncedLyrics !== undefined || cand.plainLyrics !== undefined ? cand : candStore.get(String(cand.id));
    if (!full) return { error: '후보 정보를 찾지 못했어요. 다시 검색해 주세요' };
  }
  const song = full
    ? { id: `free:${full.id}`, title: full.trackName || query, artist: full.artistName || '' }
    : { id: `free:${url}`, title: query || '주소로 연 곡', artist: '' };
  resetSong(song, true);
  S.free = true;
  S.placeholder = full ? '가사 불러오는 중…' : '페이지에서 가사를 읽는 중…';
  emit();
  const token = ++S.loadToken;
  let rec, how;
  if (full) {
    rec = await saveManualPick(song.id, full);
    how = '직접 검색';
  } else {
    const res = await pickFromUrl(song, url);
    if (token !== S.loadToken) return { ok: false };
    if (res.error) {
      S.placeholder = res.error;
      emit();
      return res;
    }
    rec = res.record;
    how = res.how;
    if (rec.trackName) S.current = { ...song, title: rec.trackName, artist: rec.artistName || '' };
  }
  if (token !== S.loadToken) return { ok: false };
  applyRecord(rec, how);
  attachTranslation(S.current, rec, token);
  return { ok: true };
}

// ===== 내 셋리스트 =====
// 송스튜디오 없이 곡을 미리 골라 목록을 만들어 두면, 다음 곡들의 가사·번안을 미리 찾아 둠
// 곡마다 고유 id(set:…)를 써서, 직접 고른 가사·맞춘 싱크도 그 곡에 붙어 저장됨
const SET_KEY = 'mySetlist';

async function loadSet() {
  try {
    const { [SET_KEY]: v } = await chrome.storage.local.get(SET_KEY);
    if (v && Array.isArray(v.items)) S.mySet = { items: v.items, cur: Number.isInteger(v.cur) ? v.cur : -1 };
  } catch { /* 처음 */ }
  setPrep();
  emit();
}

async function saveSet() {
  await chrome.storage.local.set({ [SET_KEY]: { items: S.mySet.items, cur: S.mySet.cur } }).catch(() => {});
  setPrep();
  emit();
}

/** 지금 곡 다음 몇 곡(아직 시작 전이면 앞에서부터)을 미리 찾기 대상으로 */
function setPrep() {
  if (S.running) return; // 송스튜디오 연결 중엔 그쪽 셋리스트 기준
  const from = S.mySet.cur + 1;
  S.prepTargets = S.mySet.items.slice(from, from + PREP_MAX);
  if (S.prepTargets.length) runPrefetch();
}

async function setAdd({ cand = null, preset = null, title = '', artist = '', url = '' } = {}) {
  const uid = `set:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let item;
  if (cand) {
    // 검색 후보로 추가: 그 후보를 이 곡의 가사로 바로 정해 둠
    const full = cand.syncedLyrics !== undefined || cand.plainLyrics !== undefined ? cand : candStore.get(String(cand.id));
    if (!full) return { error: '후보 정보를 찾지 못했어요. 다시 검색해 주세요' };
    item = { id: uid, title: full.trackName || title, artist: full.artistName || artist };
    await saveManualPick(uid, full);
    // 번안은 미리 찾기에서 붙임
  } else if (url) {
    // 나무위키 문서 등 주소로 추가: 지금 읽어서 가사·번안을 정해 둠
    item = { id: uid, title: title || '주소로 연 곡', artist };
    const r = await pickFromUrl(item, url).catch((e) => ({ error: e.message }));
    if (!r?.record) return { error: r?.error || '가져오지 못했어요' };
  } else if (preset) {
    // 프리셋 곡: 제목·가수로 두면 처음 찾을 때 프리셋대로 받아옴
    item = { id: uid, title: preset.title, artist: preset.artist || '' };
  } else if (title) {
    item = { id: uid, title, artist };
  } else return { error: '추가할 곡이 없어요' };
  S.mySet.items.push(item);
  await saveSet();
  flash(`셋리스트에 추가: ${item.title} (${S.mySet.items.length}번째)`);
  return { ok: true };
}

async function setRemove(id) {
  const i = S.mySet.items.findIndex((q) => q.id === id);
  if (i < 0) return;
  S.mySet.items.splice(i, 1);
  if (i < S.mySet.cur) S.mySet.cur--;
  else if (i === S.mySet.cur) S.mySet.cur = -1;
  prep.delete(String(id));
  chrome.storage.local.remove(`map:${id}`).catch(() => {});
  await saveSet();
}

async function setMove(id, dir) {
  const a = S.mySet.items;
  const i = a.findIndex((q) => q.id === id);
  const j = i + (dir < 0 ? -1 : 1);
  if (i < 0 || j < 0 || j >= a.length) return;
  [a[i], a[j]] = [a[j], a[i]];
  if (S.mySet.cur === i) S.mySet.cur = j;
  else if (S.mySet.cur === j) S.mySet.cur = i;
  await saveSet();
}

async function setClear() {
  for (const q of S.mySet.items) { prep.delete(String(q.id)); chrome.storage.local.remove(`map:${q.id}`).catch(() => {}); }
  S.mySet = { items: [], cur: -1 };
  await saveSet();
}

async function setPlay(id) {
  if (S.running) return { error: '송스튜디오 연결 중에는 쓸 수 없어요. [정지] 후에 써 주세요' };
  const i = S.mySet.items.findIndex((q) => q.id === id);
  if (i < 0) return { error: '셋리스트 마지막 곡이에요' };
  const item = S.mySet.items[i];
  S.mySet.cur = i;
  saveSet();
  const song = { id: item.id, title: item.title, artist: item.artist, set: true };
  resetSong(song, true);
  S.free = true;
  S.placeholder = '가사 불러오는 중…';
  emit();
  const token = ++S.loadToken;
  const res = await findLyrics(song).catch(() => ({ record: null }));
  if (token !== S.loadToken) return { ok: false };
  if (!res.record) {
    S.placeholder = '가사를 못 찾았어요. 검색 탭에서 셋리스트 곡의 [미리보기] → [가사 바꾸기]로 골라 주세요';
    emit();
    return { ok: false };
  }
  applyRecord(res.record, res.fromCache ? '셋리스트 (미리 찾음)' : '셋리스트');
  attachTranslation(song, res.record, token);
  return { ok: true };
}

/** 곡을 띄우지 않고 저장된(미리 찾은) 가사·번안 보기 */
async function preview(songId) {
  const rec = await loadMapping(songId).catch(() => null);
  const p = prep.get(String(songId));
  if (!rec) return { status: p?.status || null, lines: [] };
  const lyr = toLyrics(rec, alignTranslations);
  return {
    status: p?.status || (rec.namu ? 'tr' : 'ok'),
    lines: (lyr?.lines || []).map((l) => ({ text: l.text || '', tr: l.tr || '' })),
    synced: !!lyr?.synced,
    lyricsFrom: rec.trackName ? `${rec.trackName}${rec.artistName ? ` — ${rec.artistName}` : ''}` : '',
    trFrom: rec.namu ? `${rec.namu.source === 'vocaro' ? '보카로 가사 위키' : rec.namu.source === 'web' ? '웹 페이지' : rec.namu.source === 'youtube' ? '유튜브' : '나무위키'} 「${rec.namu.title}」` : '',
  };
}

loadSet();

// ===== 명령 처리 =====
export async function command(name, args = {}) {
  switch (name) {
    case 'start': return start(args.slug, { userId: args.userId || null, name: args.name || '' });
    case 'stop': return stop();
    case 'syncNow': return syncNow();
    case 'nudge': return nudge(args.ms || 0);
    case 'tapNext': return tapNext();
    case 'tapPrev': return tapPrev();
    case 'lineClick': return lineClick(args.i);
    case 'toggleMode': return toggleMode();
    case 'setMode': return setMode(args.mode);
    case 'pick': return pick(args.song, args.cand);
    case 'pickUrl': return pickUrl(args.song, args.url);
    case 'playFree': return playFree(args);
    case 'presetSearch': return searchPresets(args.q || '');
    case 'namuSearch': return namuSearchSongs(String(args.q || ''), 5).catch((e) => ({ docs: [], origTitles: [], error: e.message }));
    case 'pauseToggle': return pauseToggle();
    case 'restartSync': return restartSync();
    case 'endSong': return endSong();
    case 'changeSongName': return changeSongName(args);
    case 'prepCandidates': return prepCandidates(args.songId);
    case 'setAdd': return setAdd(args);
    case 'setRemove': return setRemove(args.id);
    case 'setMove': return setMove(args.id, args.dir || -1);
    case 'setClear': return setClear();
    case 'setPlay': return setPlay(args.id);
    case 'setNext': return setPlay(S.mySet.items[S.mySet.cur + 1]?.id);
    case 'preview': return preview(args.songId);
    case 'retryTranslation':
      if (!S.current || !S.record) return flash('가사가 있어야 번안을 찾을 수 있어요');
      // 번안이 있으면 지금 문서는 빼고 다른 문서를, 없으면 그냥 찾기
      if (S.record.namu) flash(`지금 번안(${S.record.namu.title})은 빼고 다른 번안을 찾는 중…`);
      return attachTranslation(S.current, S.record, S.loadToken, true);
    case 'state': return snapshot();
    default: return null;
  }
}

export function addView(port) {
  views.add(port);
  port.onDisconnect.addListener(() => { views.delete(port); emit(); });
  port.onMessage.addListener(async (msg) => {
    if (msg?.type === 'cmd') {
      const result = await command(msg.name, msg.args);
      if (msg.reqId) {
        try { port.postMessage({ type: 'reply', reqId: msg.reqId, result }); } catch { /* 끊김 */ }
      }
    }
    // 'ping'은 워커를 깨워두는 용도라 처리할 것 없음
  });
  port.postMessage({ type: 'state', state: snapshot() });
  emit(); // 다른 화면에 연결 수 갱신
}
