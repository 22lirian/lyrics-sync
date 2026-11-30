// FLO (music-flo.com) — 가사(일반)와 정확한 곡 길이
// 공개 API에는 타임코드가 없어서, 가사는 추정 싱크로 흘리고 곡 길이는 추정 정확도를 높이는 데 씀
import { similarity, normalize, splitArtist, cleanTitle } from './lyrics.js';
import { logNamu } from './namu.js';

const API = 'https://www.music-flo.com/api';

/** "05:33" / "1:02:03" → 초 */
export function parsePlayTime(s = '') {
  const parts = String(s).trim().split(':').map((x) => parseInt(x, 10));
  if (!parts.length || parts.some((n) => Number.isNaN(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** FLO 곡 주소 → 곡 id */
export function parseFloUrl(text = '') {
  const m = String(text).match(/music-flo\.com\/detail\/track\/(\d+)/i);
  return m ? m[1] : null;
}

/** FLO 응답 곡 → 저장용 레코드 모양 */
function toRecord(d) {
  const lyrics = String(d.lyrics || '').replace(/\r\n?/g, '\n').trim();
  return {
    id: `flo:${d.id}`,
    trackName: d.name || '',
    artistName: d.representationArtist?.name || d.artistList?.[0]?.name || '',
    duration: parsePlayTime(d.playTime),
    plainLyrics: lyrics || null,
    syncedLyrics: null,
    instrumental: false,
  };
}

export async function floTrack(id) {
  const r = await fetch(`${API}/meta/v1/track/${id}`);
  if (!r.ok) throw new Error(`FLO ${r.status}`);
  const j = await r.json();
  if (!j?.data?.id) return null;
  return toRecord(j.data);
}

/**
 * 곡 이름·가수로 FLO 검색 → 제목·가수가 맞는 곡 (가사 있는 것)
 * @returns {Promise<record | null>}
 */
export async function floSearch(song, titleOverride = '') {
  const title = cleanTitle(titleOverride || song.title) || song.title;
  const artists = splitArtist(song.artist);
  const keyword = `${title} ${artists[0] || ''}`.trim();
  let list = [];
  try {
    const r = await fetch(`${API}/search/v2/search?${new URLSearchParams({ keyword, searchType: 'TRACK', sortType: 'ACCURACY', size: '10', page: '1' })}`);
    if (!r.ok) throw new Error(`FLO ${r.status}`);
    const j = await r.json();
    const groups = j?.data?.list || [];
    list = groups.flatMap((g) => (Array.isArray(g?.list) ? g.list : [])).filter((x) => x?.id);
  } catch (e) {
    logNamu(`[FLO] 검색 실패: ${e.message}`);
    return null;
  }
  const scored = list
    .map((x) => {
      const ts = similarity(normalize(title), normalize(x.name || ''));
      const an = x.representationArtist?.name || x.artistList?.[0]?.name || '';
      const a = Math.max(0, ...artists.map((v) => similarity(normalize(v), normalize(an))));
      return { x, ts, a, s: ts * 0.65 + a * 0.35 };
    })
    .filter((c) => c.ts >= 0.8 && (c.a >= 0.5 || c.ts >= 0.95))
    .sort((p, q) => q.s - p.s);
  for (const c of scored.slice(0, 3)) {
    try {
      const rec = await floTrack(c.x.id);
      if (rec?.plainLyrics) {
        logNamu(`[FLO] ${rec.trackName} — ${rec.artistName} (${Math.floor(rec.duration / 60)}:${String(rec.duration % 60).padStart(2, '0')})`);
        return rec;
      }
    } catch { /* 다음 후보 */ }
  }
  logNamu(`[FLO] "${keyword}" 맞는 곡 없음`);
  return null;
}

/**
 * 검색 탭용: 검색어 그대로 FLO 검색 → 가사 있는 곡 몇 개 (일반 가사, 싱크 없음)
 * @returns {Promise<record[]>}
 */
export async function floSearchList(q, n = 4) {
  let list = [];
  try {
    const r = await fetch(`${API}/search/v2/search?${new URLSearchParams({ keyword: q, searchType: 'TRACK', sortType: 'ACCURACY', size: '10', page: '1' })}`);
    if (!r.ok) return [];
    const j = await r.json();
    list = (j?.data?.list || []).flatMap((g) => (Array.isArray(g?.list) ? g.list : [])).filter((x) => x?.id);
  } catch { return []; }
  // 반주(inst., MR) 버전은 가사가 없으니 뺌
  list = list.filter((x) => !/\b(inst\.?|instrumental|mr)\b|반주/i.test(x.name || '')).slice(0, n);
  const recs = await Promise.all(list.map((x) => floTrack(x.id).catch(() => null)));
  return recs.filter((r) => r?.plainLyrics).map((r) => ({ ...r, albumName: 'FLO 일반 가사' }));
}
