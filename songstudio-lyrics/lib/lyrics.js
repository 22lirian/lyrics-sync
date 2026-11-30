// LRCLIB 가사 검색 + 매칭 + 캐시
const LRCLIB = 'https://lrclib.net/api';

// 자동 채택 기준
const AUTO_SCORE = 0.8;
const AUTO_TITLE_MIN = 0.7;

// ===== 문자열 처리 =====

/** 비교용 정규화: 괄호/피처링/방송태그/공백/특수문자 제거 */
export function normalize(s = '') {
  return String(s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]|【.*?】|「|」|『|』/g, ' ')
    .replace(/\b(feat|ft)\.?\s.*$/i, ' ')
    .replace(/\b(mr|inst|instrumental|live|ver|version|cover|acoustic)\b\.?/gi, ' ')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/** 검색어용 제목: 괄호 내용만 빼고 원문 유지 */
export function cleanTitle(s = '') {
  return String(s)
    .normalize('NFKC')
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/\b(MR|Inst\.?)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * LRCLIB 제목에 가수 이름이 앞에 붙은 경우 떼기
 * "King Gnu - 三文小説" (가수 King Gnu) → "三文小説"
 */
export function stripArtistPrefix(trackName = '', artistName = '') {
  const t = String(trackName).trim();
  const a = String(artistName).trim();
  if (!a) return t;
  const esc = a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = t.match(new RegExp(`^${esc}\\s*[-–—:|｜/]\\s*(.+)$`, 'i'));
  return m ? m[1].trim() : t;
}

/**
 * 가수 표기를 후보 여러 개로 분리
 * "트와일라잇 ost(Christina Perri)" → ["Christina Perri", "트와일라잇 ost"]
 * "A & B" → ["A & B", "A", "B"]
 */
export function splitArtist(artist = '') {
  const s = String(artist).normalize('NFKC');
  const out = [];
  const inParen = [...s.matchAll(/[(\[]([^)\]]+)[)\]]/g)].map((m) => m[1].trim());
  const outside = s.replace(/[(\[][^)\]]*[)\]]/g, ' ').replace(/\s+/g, ' ').trim();
  for (const p of inParen) out.push(p);
  if (outside) out.push(outside);
  for (const part of [...out]) {
    const pieces = part.split(/\s*(?:,|&|\/|\bx\b|\bfeat\.?|\bft\.?)\s*/i).map((x) => x.trim()).filter(Boolean);
    if (pieces.length > 1) out.push(...pieces);
  }
  // ost 같은 꼬리표만 남은 후보는 뒤로
  const uniq = [...new Set(out.filter(Boolean))];
  return uniq.sort((a, b) => Number(/\bost\b/i.test(a)) - Number(/\bost\b/i.test(b)));
}

function bigrams(s) {
  if (s.length < 2) return [s];
  const a = [];
  for (let i = 0; i < s.length - 1; i++) a.push(s.slice(i, i + 2));
  return a;
}

/** 0~1 유사도 (Dice 계수 + 포함 관계 보정). raw=true면 보정 없이 Dice만 */
export function similarity(a, b, raw = false) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = bigrams(a);
  const B = bigrams(b);
  const m = new Map();
  for (const g of A) m.set(g, (m.get(g) || 0) + 1);
  let inter = 0;
  for (const g of B) {
    const c = m.get(g);
    if (c) {
      inter++;
      m.set(g, c - 1);
    }
  }
  let dice = (2 * inter) / (A.length + B.length);
  if (raw) return dice;
  const short = a.length < b.length ? a : b;
  const long = a.length < b.length ? b : a;
  if (short.length >= 3 && long.includes(short)) dice = Math.max(dice, 0.85);
  return dice;
}

export function scoreCandidate(song, cand) {
  const t = similarity(normalize(song.title), normalize(cand.trackName || cand.name));
  const artists = splitArtist(song.artist).map(normalize);
  const ca = normalize(cand.artistName);
  const a = Math.max(0, ...artists.map((x) => similarity(x, ca)));
  const syncBonus = cand.syncedLyrics ? 0.05 : 0;
  return { score: t * 0.65 + a * 0.35 + syncBonus, title: t, artist: a };
}

// ===== LRC 파싱 =====

/** "[mm:ss.xx] 가사" → [{ t: 초, text }] (시간순) */
export function parseLrc(lrc = '') {
  const tagRe = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  const out = [];
  for (const raw of String(lrc).split(/\r?\n/)) {
    const tags = [...raw.matchAll(tagRe)];
    if (!tags.length) continue;
    const text = raw.replace(tagRe, '').trim();
    for (const m of tags) {
      const frac = m[3] ? parseInt(m[3], 10) / 10 ** m[3].length : 0;
      out.push({ t: parseInt(m[1], 10) * 60 + parseInt(m[2], 10) + frac, text: text || '♪' });
    }
  }
  return out.sort((x, y) => x.t - y.t);
}

/**
 * 저장 레코드 → 화면용 가사 [{ t?, text, tr? }]
 * rec.namu.units 가 있으면 번역을 붙인다 (alignFn 주입: 순환 import 방지)
 */
export function toLyrics(rec, alignFn = null) {
  if (!rec) return null;
  const units = rec.namu?.units || [];
  if (rec.instrumental) return { synced: false, lines: [{ text: '(연주곡)' }] };
  if (rec.syncedLyrics) {
    let lines = parseLrc(rec.syncedLyrics);
    if (lines.length) {
      if (units.length && alignFn) lines = alignFn(lines, units);
      return { synced: true, lines };
    }
  }
  if (rec.plainLyrics) {
    let lines = rec.plainLyrics.split(/\r?\n/).map((s) => ({ text: s.trim() }));
    if (units.length && alignFn) lines = alignFn(lines, units);
    return { synced: false, lines };
  }
  if (units.length) {
    // LRCLIB에 없고 나무위키에만 있는 곡 → 탭 모드
    return { synced: false, lines: units.map((u) => ({ text: u.orig, tr: u.tr })) };
  }
  return null;
}

/**
 * 싱크 없는 가사에 곡 길이 기준 추정 타이밍 붙이기
 * 전주(8%, 최대 20초)·후주(최대 15초)를 빼고, 남은 시간을 줄 길이에 비례해 나눔. 빈 줄은 짧은 쉼
 */
export function estimateTimings(lines = [], duration = 0) {
  const dur = duration > 30 ? duration : 240;
  const intro = Math.min(20, dur * 0.08);
  const outro = Math.min(15, dur * 0.06);
  const span = Math.max(30, dur - intro - outro);
  const w = lines.map((ln) => {
    const n = String(ln.text || '').replace(/[^\p{L}\p{N}]/gu, '').length;
    return n ? 1 + n / 12 : 0.6;
  });
  const total = w.reduce((a, b) => a + b, 0) || 1;
  let acc = 0;
  return lines.map((ln, i) => {
    const t = intro + (span * acc) / total;
    acc += w[i];
    return { ...ln, t: Math.round(t * 100) / 100 };
  });
}

// ===== LRCLIB API =====

export async function lrclibSearch(params) {
  const qs = new URLSearchParams(params).toString();
  const r = await fetch(`${LRCLIB}/search?${qs}`);
  if (!r.ok) throw new Error(`LRCLIB ${r.status}`);
  const j = await r.json();
  return Array.isArray(j) ? j : [];
}

/** 저장할 때 필요한 필드만 */
export function slim(rec, auto = false) {
  return {
    id: rec.id,
    trackName: rec.trackName || rec.name || '',
    artistName: rec.artistName || '',
    duration: rec.duration || 0,
    instrumental: !!rec.instrumental,
    syncedLyrics: rec.syncedLyrics || null,
    plainLyrics: rec.syncedLyrics ? null : rec.plainLyrics || null, // 싱크 가사가 있으면 일반 가사는 저장 안 함
    auto,
    namu: rec.namu
      ? { title: rec.namu.title, source: rec.namu.source || 'namu', ...(rec.namu.path ? { path: rec.namu.path } : {}), ...(rec.namu.trFixV2 ? { trFixV2: true } : {}), units: (rec.namu.units || []).map((u) => ({ orig: u.orig, tr: u.tr })) } // 발음은 저장 안 함
      : null,
    namuCheckedAt: rec.namuCheckedAt || 0,
    namuRejected: Array.isArray(rec.namuRejected) ? rec.namuRejected.slice(-10) : [],
    learnedTimes: !rec.syncedLyrics && Array.isArray(rec.learnedTimes) ? rec.learnedTimes : null, // 내가 맞춘 싱크
    learnedAt: rec.learnedAt || 0,
    presetTr: rec.presetTr || null, // 프리셋이 지정한 번안 문서
    presetKey: rec.presetKey || '', // 어느 프리셋 곡에서 왔는지 (제목|가수)
    fromPreset: !!rec.fromPreset, // 프리셋 그대로 (사용자가 고치지 않음) → 프리셋이 바뀌면 다시 받음
    songTitle: rec.songTitle || '', // 노래책 표기 (내보내기용)
    songArtist: rec.songArtist || '',
    names: Array.isArray(rec.names) ? rec.names.filter((n) => n?.title).map((n) => ({ title: String(n.title), artist: String(n.artist || '') })) : [], // 노래책 이름들
    aliases: rec.aliases?.titles || rec.aliases?.artists ? { titles: [...(rec.aliases.titles || [])], artists: [...(rec.aliases.artists || [])] } : null, // 프리셋에서 온 다른 이름
    savedAt: Date.now(),
  };
}

/** 같은 곡(제목+가수) 중복 제거, 싱크 가사 있는 쪽 우선 */
export function dedupe(list) {
  const map = new Map();
  for (const c of list) {
    const k = `${normalize(c.trackName || c.name)}|${normalize(c.artistName)}`;
    const prev = map.get(k);
    if (!prev || (!prev.syncedLyrics && c.syncedLyrics)) map.set(k, c);
  }
  return [...map.values()];
}

/** 사용자가 직접 입력한 검색어로 검색 */
export async function searchByQuery(q) {
  const list = dedupe(await lrclibSearch({ q }));
  return list.sort((a, b) => Number(!!b.syncedLyrics) - Number(!!a.syncedLyrics));
}

/**
 * 셋리스트 곡으로 자동 검색
 * 1) 제목 + 가수(분리된 후보마다)
 * 2) "가수 제목" 통합 검색
 * 3) 제목만
 * 4) (못 찾으면) 가수만 → 수동 선택용 후보 목록
 */
export async function autoSearch(song) {
  const title = cleanTitle(song.title) || song.title;
  const artists = splitArtist(song.artist);
  const queries = [];
  for (const a of artists.slice(0, 3)) queries.push({ track_name: title, artist_name: a });
  if (artists[0]) queries.push({ q: `${artists[0]} ${title}` });
  queries.push({ q: title });

  const seen = new Map();
  let best = null;

  const consume = (list) => {
    for (const c of list) {
      if (seen.has(c.id)) continue;
      const s = scoreCandidate(song, c);
      seen.set(c.id, { ...c, _score: s.score, _title: s.title });
      if (s.score >= AUTO_SCORE && s.title >= AUTO_TITLE_MIN && (!best || s.score > best._score)) {
        best = seen.get(c.id);
      }
    }
  };

  for (const p of queries) {
    try {
      consume(await lrclibSearch(p));
    } catch (e) {
      console.warn('LRCLIB 검색 실패', p, e);
    }
    if (best && best.syncedLyrics) break;
  }

  // 자동 매칭 실패 → 가수 곡 목록을 후보로 (한국어 번역 제목인 J-POP 등)
  if (!best) {
    for (const a of artists.slice(0, 2)) {
      try {
        consume(await lrclibSearch({ q: a }));
      } catch (e) {
        console.warn('LRCLIB 가수 검색 실패', a, e);
      }
    }
  }

  const candidates = dedupe([...seen.values()]).sort(
    (x, y) => y._score - x._score || Number(!!y.syncedLyrics) - Number(!!x.syncedLyrics)
  );
  return { best, candidates: candidates.slice(0, 30) };
}

// ===== 캐시 (곡 id → 가사) =====

const mapKey = (songId) => `map:${songId}`;

export async function loadMapping(songId) {
  const key = mapKey(songId);
  const got = await chrome.storage.local.get(key);
  return got[key] || null;
}

export async function saveMapping(songId, rec, auto = false) {
  const data = slim(rec, auto);
  await chrome.storage.local.set({ [mapKey(songId)]: data });
  return data;
}

export async function clearMapping(songId) {
  await chrome.storage.local.remove(mapKey(songId));
}

/** 저장된 가사 전체 삭제 (설정·학습 지연값은 유지) */
export async function clearAllMappings() {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith('map:'));
  if (keys.length) await chrome.storage.local.remove(keys);
  return keys.length;
}

/** 저장 현황: 곡 수, 사용 바이트 */
export async function storageStats() {
  const all = await chrome.storage.local.get(null);
  const count = Object.keys(all).filter((k) => k.startsWith('map:')).length;
  const bytes = await chrome.storage.local.getBytesInUse(null);
  return { count, bytes };
}
