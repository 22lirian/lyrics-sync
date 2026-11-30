// 프리셋: "이 곡은 어디서 가사·번안을 가져올지"를 미리 정해 둔 목록 (가사 본문은 없음)
// 파일 형식(JSON):
// { "format": "songstudio-lyrics-preset", "version": 1, "songs": [
//   { "title", "artist", "aliases": { "titles": [], "artists": [] },
//     "lyrics": { "source": "lrclib" | "flo", "id": 123 },
//     "translation": { "source": "namu" | "vocaro", "title" | "path" },
//     "learnedTimes": [초, ...] } ] }
import { normalize, cleanTitle, splitArtist, similarity, loadMapping, saveMapping } from './lyrics.js';
import { floTrack } from './flo.js';
import { extractFromHtml } from './generic.js';

const KEY = 'presets';
const FORMAT = 'songstudio-lyrics-preset';

const nt = (s) => normalize(cleanTitle(String(s || '')) || String(s || ''));
const na = (s) => normalize(String(s || ''));

/** 프리셋 곡 하나를 가리키는 키 (제목|가수) */
export const presetKeyOf = (e) => `${nt(e?.title)}|${na(e?.artist)}`;
const LYRIC_SOURCES = ['lrclib', 'flo', 'url'];

/** 프리셋 중 일반 사이트(가사 블로그 등)에서 가사를 읽는 곡들의 사이트 주소 (읽기 권한 확인용) */
export function urlOrigins(list = []) {
  const out = new Set();
  for (const e of list) {
    for (const u of [e?.lyrics?.source === 'url' ? e.lyrics.url : null, e?.translation?.source === 'url' ? e.translation.url : null]) {
      if (!u) continue;
      try { out.add(new URL(u).origin); } catch { /* 잘못된 주소 */ }
    }
  }
  return [...out];
}
/** 비교용: 사용자가 고친 표시 같은 건 빼고 내용만 */
const sig = (e) => JSON.stringify({ l: e.lyrics ? [e.lyrics.source, String(e.lyrics.id ?? e.lyrics.url)] : null, t: e.translation || null, x: e.learnedTimes || null });

/** 노래책 표기 "가수 - 제목"도 나눠서 비교 */
function titleForms(title, artist) {
  const forms = [nt(title)];
  const m = String(title || '').match(/^(.+?)\s+-\s+(.+)$/);
  if (m) forms.push(nt(m[2]));
  if (artist) forms.push(nt(String(title).replace(new RegExp(`^${String(artist).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*-\\s*`), '')));
  return [...new Set(forms.filter(Boolean))];
}

function entryTitles(e) {
  return [...new Set([e.title, ...(e.aliases?.titles || []), e.lyrics?.trackName].filter(Boolean).map(nt))];
}
function entryArtists(e) {
  return [...new Set([e.artist, ...(e.aliases?.artists || []), e.lyrics?.artistName].filter(Boolean).flatMap((a) => [a, ...splitArtist(a)]).map(na))];
}

export async function loadPresets() {
  const got = (await chrome.storage.local.get(KEY))[KEY];
  return Array.isArray(got) ? got : [];
}

/** 곡(송스튜디오 곡 / 검색 곡)에 맞는 프리셋 */
export async function findPreset(song) {
  const list = await loadPresets();
  if (!list.length || !song?.title) return null;
  const tf = titleForms(song.title, song.artist);
  const sa = [song.artist, ...splitArtist(song.artist || '')].filter(Boolean).map(na);
  let best = null;
  for (const e of list) {
    const et = entryTitles(e);
    if (!tf.some((t) => et.includes(t))) continue;
    const ea = entryArtists(e);
    // 가수가 둘 다 있으면 맞아야 함 (동명곡 구분). 노래책에 가수가 없으면 제목만으로
    const artistOk = !sa.length || sa.some((a) => ea.some((b) => a === b || similarity(a, b) >= 0.8 || a.includes(b) || b.includes(a)));
    if (!artistOk) continue;
    best = e;
    break;
  }
  return best;
}

/** 검색창 글자로 프리셋 찾기 (직접 검색 모드에서 맨 위에 보여줌) */
export async function searchPresets(q) {
  const list = await loadPresets();
  const k = na(q);
  if (!k || !list.length) return [];
  // 검색어 낱말 (예: "요루시카 비와" → 요루시카, 비와). 낱말마다 제목에 있으면 2점, 가수에 있으면 1점
  // 짧은 낱말(IA 등 2글자 이하)은 이름과 통째로 같을 때만 맞음 — 전엔 "maniac" 안의 "ia" 때문에 IA 곡들이 다 떴음
  const words = [...new Set([k, ...String(q).split(/[\s,/·\-]+/).map(na)].filter(Boolean))];
  // 부분 일치는 한글·한자·가나 2글자 이상, 로마자 4글자 이상부터 (Ado가 shADOw에 걸리지 않게)
  const longEnough = (w) => (/[^a-z0-9]/.test(w) ? w.length >= 2 : w.length >= 4);
  const has = (fields, w) => fields.some((x) => x && (x === w || (longEnough(w) && x.includes(w)) || (longEnough(x) && (/[^a-z0-9]/.test(x) || x.length >= 5) && w.includes(x))));
  return list
    .map((e) => {
      const T = entryTitles(e), A = entryArtists(e);
      let s = 0;
      for (const w of words) s += has(T, w) ? 2 : has(A, w) ? 1 : 0;
      if (T.includes(k)) s += 5; // 제목이 검색어와 똑같음
      return { e, s };
    })
    .filter((r) => r.s > 0)
    .sort((x, y) => y.s - x.s)
    .slice(0, 10)
    .map((r) => r.e);
}

/** 프리셋 파일 가져오기. 같은 곡(제목+가수)은 overwrite면 덮어씀 */
export async function importPresets(json, { overwrite = true } = {}) {
  let data = json;
  if (typeof json === 'string') data = JSON.parse(json);
  if (!data || data.format !== FORMAT || !Array.isArray(data.songs)) throw new Error('프리셋 파일 형식이 아니에요');
  const list = await loadPresets();
  const keyOf = presetKeyOf;
  const idx = new Map(list.map((e, i) => [keyOf(e), i]));
  const changed = new Set(); // 내용이 바뀐 프리셋 곡 → 예전에 받아 둔 저장본을 지워서 새로 받게
  let added = 0, updated = 0, skipped = 0, keptMine = 0;
  for (const raw of data.songs) {
    if (!raw?.title) { skipped++; continue; }
    const e = {
      title: String(raw.title),
      artist: String(raw.artist || ''),
      aliases: { titles: [...(raw.aliases?.titles || [])].map(String), artists: [...(raw.aliases?.artists || [])].map(String) },
      lyrics: raw.lyrics?.source === 'url' && /^https?:\/\//i.test(raw.lyrics.url || '') ? { source: 'url', url: String(raw.lyrics.url), duration: Number(raw.lyrics.duration) || 0 }
        : LYRIC_SOURCES.includes(raw.lyrics?.source) && raw.lyrics.id ? { ...raw.lyrics, id: raw.lyrics.source === 'lrclib' ? Number(raw.lyrics.id) : String(raw.lyrics.id) } : null,
      translation: raw.translation?.source && (raw.translation.title || raw.translation.path || raw.translation.url) ? { ...raw.translation } : null,
      learnedTimes: Array.isArray(raw.learnedTimes) ? raw.learnedTimes.map(Number) : null,
    };
    if (!e.lyrics && !e.translation) { skipped++; continue; }
    const k = keyOf(e);
    if (idx.has(k)) {
      const old = list[idx.get(k)];
      if (sig(old) === sig(e)) { skipped++; continue; } // 같은 내용
      if (old.userFixedAt) { keptMine++; continue; } // 내가 앱에서 고친 곡은 유지
      if (overwrite) { list[idx.get(k)] = e; updated++; changed.add(k); } else skipped++;
    } else {
      idx.set(k, list.length);
      list.push(e);
      added++;
    }
  }
  await chrome.storage.local.set({ [KEY]: list });
  // 바뀐 곡: 프리셋 그대로 받아 둔 저장본만 지움 (직접 고른 가사·직접 딴 싱크는 그대로)
  let refreshed = 0;
  if (changed.size) {
    const all = await chrome.storage.local.get(null);
    const del = Object.entries(all).filter(([key, m]) => key.startsWith('map:') && m?.fromPreset && changed.has(m.presetKey)).map(([key]) => key);
    if (del.length) await chrome.storage.local.remove(del);
    refreshed = del.length;
  }
  return { added, updated, skipped, keptMine, refreshed, total: list.length };
}

/**
 * 앱에서 프리셋 곡을 고쳤을 때 (가사 다시 고르기 · 주소로 바꾸기 · 싱크 따기)
 * 프리셋 목록의 그 곡도 고친 내용으로 바꿔 둠 → 내보내기하면 고친 내용이 나감
 * @returns 고친 프리셋 곡 | null (프리셋 곡이 아님)
 */
export async function fixPresetFromRecord(song, rec) {
  const list = await loadPresets();
  if (!list.length || !rec) return null;
  let i = rec.presetKey ? list.findIndex((e) => presetKeyOf(e) === rec.presetKey) : -1;
  if (i < 0) {
    const e = await findPreset(song);
    i = e ? list.indexOf(list.find((x) => presetKeyOf(x) === presetKeyOf(e))) : -1;
  }
  if (i < 0) return null;
  const e = { ...list[i] };
  const id = String(rec.id);
  const meta = { trackName: rec.trackName || '', artistName: rec.artistName || '', duration: Math.round(rec.duration || 0) };
  if (/^\d+$/.test(id)) e.lyrics = { source: 'lrclib', id: Number(id), ...meta };
  else if (id.startsWith('flo:')) e.lyrics = { source: 'flo', id: id.slice(4), ...meta };
  else if (id.startsWith('web:')) e.lyrics = { source: 'url', url: id.slice(4), duration: meta.duration };
  else e.lyrics = null; // 나무위키·블로그 등 페이지 가사 → 번안 문서로만 남김
  if (rec.namu) {
    if (rec.namu.source === 'vocaro') e.translation = { source: 'vocaro', path: rec.namu.path || null, title: rec.namu.title, verified: true };
    else if (!rec.namu.source || rec.namu.source === 'namu') e.translation = { source: 'namu', title: rec.namu.title, verified: true };
    else if (rec.namu.source === 'web' && rec.namu.path) e.translation = { source: 'url', url: rec.namu.path, title: rec.namu.title };
  }
  e.learnedTimes = !rec.syncedLyrics && Array.isArray(rec.learnedTimes) && rec.learnedTimes.length ? rec.learnedTimes : null;
  if (!e.lyrics && !e.translation) return null;
  e.userFixedAt = Date.now();
  list[i] = e;
  await chrome.storage.local.set({ [KEY]: list });
  return e;
}

export async function clearPresets() {
  await chrome.storage.local.remove(KEY);
}

/** 저장된 곡의 노래책 이름들 (직접 적은 것 + 송스튜디오 셋리스트 표기) */
export function namesOf(m) {
  const out = [];
  const push = (t, a) => {
    if (!t) return;
    if (out.some((x) => nt(x.title) === nt(t) && na(x.artist) === na(a))) return;
    out.push({ title: String(t), artist: String(a || '') });
  };
  for (const n of m?.names || []) push(n.title, n.artist);
  if (m?.songTitle) push(m.songTitle, m.songArtist);
  return out;
}

/** 저장된 곡들(내가 고르고 맞춘 것) → 프리셋 파일
 *  대표 이름 = 노래책 이름 첫 번째 (없으면 LRCLIB 원제). 나머지 노래책 이름·원제는 aliases로
 *  → 노래책마다 표기가 달라도, 송스튜디오 셋리스트든 직접 검색이든 알아봄 */
export async function exportPresets(name = '내 프리셋', { includePresets = true } = {}) {
  const all = await chrome.storage.local.get(null);
  const songs = [];
  const seen = new Set();
  for (const [k, m] of Object.entries(all)) {
    if (!k.startsWith('map:') || !m) continue;
    const lrcId = /^\d+$/.test(String(m.id)) ? Number(m.id) : null;
    const floId = String(m.id).startsWith('flo:') ? String(m.id).slice(4) : null;
    const webUrl = String(m.id).startsWith('web:') ? String(m.id).slice(4) : null;
    const fromDoc = !m.namu ? null
      : m.namu.source === 'vocaro' ? { source: 'vocaro', path: m.namu.path || null, title: m.namu.title, verified: true }
      : m.namu.source === 'web' ? (m.namu.path ? { source: 'url', url: m.namu.path, title: m.namu.title } : null)
      : m.namu.source && m.namu.source !== 'namu' ? null : { source: 'namu', title: m.namu.title, verified: true };
    const tr = fromDoc || (m.presetTr ? { ...m.presetTr } : null); // 번안을 아직 확인 못 한 프리셋 곡은 받은 그대로
    if (!lrcId && !floId && !webUrl && !tr && !m.learnedTimes) continue;
    const names = namesOf(m);
    const primary = names[0] || { title: m.trackName, artist: m.artistName || '' };
    if (!primary.title) continue;
    const dk = presetKeyOf(primary);
    if (seen.has(dk)) continue;
    seen.add(dk);
    const titles = [...new Set([...names.slice(1).map((n) => n.title), ...(m.aliases?.titles || []), m.trackName].filter((t) => t && nt(t) !== nt(primary.title)))];
    const artists = [...new Set([...names.map((n) => n.artist), ...(m.aliases?.artists || []), m.artistName].filter((x) => x && na(x) !== na(primary.artist)))];
    songs.push({
      title: primary.title,
      artist: primary.artist,
      ...(titles.length || artists.length ? { aliases: { titles, artists } } : {}),
      ...(lrcId || floId ? { lyrics: { source: lrcId ? 'lrclib' : 'flo', id: lrcId || floId, trackName: m.trackName, artistName: m.artistName, duration: m.duration || 0 } } : {}),
      ...(webUrl ? { lyrics: { source: 'url', url: webUrl, duration: m.duration || 0 } } : {}),
      ...(tr ? { translation: tr } : {}),
      ...(m.learnedTimes ? { learnedTimes: m.learnedTimes } : {}),
    });
  }
  // 가져온 프리셋 중 아직 안 띄워 본 곡도 같이 (내가 고친 곡·띄운 곡은 위에서 이미 들어감)
  let fromPresets = 0;
  if (includePresets) {
    for (const e of await loadPresets()) {
      const k = presetKeyOf(e);
      if (seen.has(k)) continue;
      seen.add(k);
      const { userFixedAt, ...clean } = e;
      songs.push(clean);
      fromPresets++;
    }
  }
  return { format: FORMAT, version: 1, name, createdAt: new Date().toISOString().slice(0, 10), songs, _count: { mine: songs.length - fromPresets, fromPresets } };
}

/** 프리셋 → 바로 쓸 수 있는 레코드 (LRCLIB에서 가사를 받아옴). 못 받으면 null */
export async function presetRecord(entry) {
  if (!entry) return null;
  let rec = null;
  if (entry.lyrics?.source === 'lrclib') {
    try {
      const r = await fetch(`https://lrclib.net/api/get/${encodeURIComponent(entry.lyrics.id)}`, { cache: 'no-store' });
      if (r.ok) {
        const j = await r.json();
        if (j && (j.syncedLyrics || j.plainLyrics || j.instrumental)) {
          rec = { id: j.id, trackName: j.trackName, artistName: j.artistName, albumName: j.albumName, duration: j.duration, instrumental: !!j.instrumental, syncedLyrics: j.syncedLyrics || null, plainLyrics: j.plainLyrics || null };
        }
      }
    } catch { /* 아래로 */ }
  } else if (entry.lyrics?.source === 'url') {
    // 가사 블로그 등 일반 사이트: 그 사이트 읽기 권한이 있어야 함 (설정 > 프리셋에서 허용)
    try {
      const origin = new URL(entry.lyrics.url).origin;
      const ok = await chrome.permissions?.contains?.({ origins: [`${origin}/*`] }).catch(() => false);
      if (ok) {
        const r = await fetch(entry.lyrics.url, { credentials: 'omit' });
        if (r.ok) {
          const ex = extractFromHtml(await r.text());
          const base = { id: `web:${entry.lyrics.url}`, trackName: entry.title, artistName: entry.artist || '', duration: entry.lyrics.duration || 0 };
          if (ex.units) rec = { ...base, namu: { title: ex.title || entry.title, source: 'web', units: ex.units } };
          else if (ex.plain) rec = { ...base, plainLyrics: ex.plain.join('\n'), syncedLyrics: null };
        }
      }
    } catch { /* 아래로 */ }
  } else if (entry.lyrics?.source === 'flo') {
    try {
      const f = await floTrack(entry.lyrics.id);
      if (f?.plainLyrics) rec = f;
    } catch { /* 아래로 */ }
  }
  if (!rec && !entry.translation) return null;
  if (!rec) rec = { id: `preset:${nt(entry.title)}`, trackName: entry.title, artistName: entry.artist, duration: entry.lyrics?.duration || 0 };
  return {
    ...rec,
    learnedTimes: !rec.syncedLyrics && entry.learnedTimes?.length ? entry.learnedTimes : null,
    presetTr: entry.translation || null,
    names: [{ title: entry.title, artist: entry.artist || '' }],
    aliases: entry.aliases || null,
    presetKey: presetKeyOf(entry),
    fromPreset: true,
  };
}

/** 송스튜디오 셋리스트 곡이면 그 표기를 노래책 이름으로 자동 기록. 바뀌었으면 새 레코드 반환 */
export async function rememberSongName(song, record) {
  if (!song?.title || !record) return null;
  if (/^(free|preset):/.test(String(song.id))) return null; // 직접 검색 곡의 제목은 LRCLIB 원제라 노래책 이름이 아님
  if (namesOf(record).some((n) => nt(n.title) === nt(song.title) && na(n.artist) === na(song.artist))) return null;
  return editNames(song.id, record.id, (names) => [...names, { title: song.title, artist: song.artist || '' }]);
}

/** 노래책 이름 고치기 (추가/삭제). fn: 지금 이름 목록 → 새 목록 */
export async function editNames(songId, recordId, fn) {
  const cur = await loadMapping(songId);
  if (!cur || String(cur.id) !== String(recordId)) return null;
  const names = fn(namesOf(cur)).filter((n) => n?.title);
  return saveMapping(songId, { ...cur, names, songTitle: '', songArtist: '' }, cur.auto);
}
