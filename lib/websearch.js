// 다음(Daum) 웹검색으로 곡 식별
// 검색 결과에서
//   - 나무위키 문서 주소 (문서 제목을 추측하지 않고 바로 열기)
//   - 원제 후보 (결과 제목/요약에 반복해서 나오는 일본어·한자 제목)
// 를 뽑는다. 키는 카카오 디벨로퍼스 REST API 키 (사용자 본인 발급)
import { compact } from './namu.js';
import { splitArtist, cleanTitle, searchByQuery, dedupe } from './lyrics.js';
import { floSearchList } from './flo.js';

const DAUM_WEB = 'https://dapi.kakao.com/v2/search/web';

export class SearchKeyError extends Error {}

// ===== 키 =====
let keyCache;
export async function getKakaoKey() {
  if (keyCache === undefined) {
    const { kakaoKey } = await chrome.storage.local.get('kakaoKey');
    keyCache = (kakaoKey || '').trim();
  }
  return keyCache;
}
if (globalThis.chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch.kakaoKey) keyCache = (ch.kakaoKey.newValue || '').trim();
  });
}

// ===== API =====
export function stripTags(s = '') {
  return String(s)
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export async function daumWebSearch(query, key, size = 10) {
  const qs = new URLSearchParams({ query, size: String(size) });
  const r = await fetch(`${DAUM_WEB}?${qs}`, { headers: { Authorization: `KakaoAK ${key}` } });
  if (r.status === 401) throw new SearchKeyError('카카오 REST API 키가 올바르지 않아요');
  if (r.status === 403) {
    let msg = '';
    try { msg = (await r.json())?.msg || ''; } catch { /* 본문 없음 */ }
    throw new SearchKeyError(`다음 검색 API 사용 권한이 없어요${msg ? ` (${msg})` : ''}`);
  }
  if (r.status === 429) throw new Error('다음 검색 일일 한도를 넘었어요');
  if (!r.ok) throw new Error(`다음 검색 오류 ${r.status}`);
  const j = await r.json();
  return (j.documents || []).map((d) => ({
    title: stripTags(d.title),
    contents: stripTags(d.contents),
    url: String(d.url || ''),
  }));
}

// ===== 결과 분석 (순수 함수) =====

/** 결과에서 나무위키 문서 제목들 (나온 순서) */
export function namuTitlesFrom(results) {
  const out = [];
  for (const r of results) {
    const m = r.url.match(/^https?:\/\/(?:www\.)?namu\.wiki\/w\/([^?#]+)/);
    if (!m) continue;
    let t;
    try { t = decodeURIComponent(m[1]); } catch { continue; }
    if (/^(틀|분류|파일|사용자|나무위키):/.test(t)) continue;
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

// 일본어/한자로 된 구간 (중간 공백 허용, 라틴 문자는 제외 → "明日への手紙 Aoi Teshima" 에서 "明日への手紙"만)
const CJK = '\\u3040-\\u30FF\\u3400-\\u9FFF\\u3005';
const CJK_RUN = new RegExp(`[${CJK}][${CJK}\\u30FC0-9・!?〜~ー\\-]*(?:[ 　][${CJK}][${CJK}\\u30FC0-9・!?〜~ー\\-]*)*`, 'g');

/**
 * 결과 제목(가중치 2)·요약(가중치 1)에 나오는 일본어/한자 구간을 세어서 원제 후보로
 * 가수 이름(手嶌葵 등)도 섞일 수 있지만 LRCLIB 단계에서 제목 일치로 걸러짐
 */
export function originalTitlesFrom(results, song) {
  const artistC = splitArtist(song.artist).map(compact).filter(Boolean);
  const count = new Map();
  const add = (c, w) => {
    c = c.replace(/^[\s\-–—~〜:|·,]+|[\s\-–—~〜:|·,]+$/g, '').trim();
    const cc = compact(c);
    if (cc.length < 2) return;
    if (artistC.includes(cc)) return;
    count.set(c, (count.get(c) || 0) + w);
  };
  for (const r of results) {
    for (const [text, w] of [[r.title, 2], [r.contents, 1]]) {
      for (const m of String(text).normalize('NFKC').matchAll(CJK_RUN)) add(m[0], w);
    }
  }
  return [...count.entries()]
    .filter(([, n]) => n >= 2) // 한 번만 스친 건 제외
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .map(([c]) => c)
    .slice(0, 5);
}

/**
 * 곡 식별
 * 반환: { namuTitles, origTitles, text } | null(키 없음)
 *   text: 결과 전체(compact) — LRCLIB 후보의 가수 이름이 검색 결과에 나오는지 확인용
 */
export async function identifySong(song) {
  const key = await getKakaoKey();
  if (!key) return null;
  const query = `${cleanTitle(song.title)} ${splitArtist(song.artist)[0] || ''}`.trim();
  let results = await daumWebSearch(query, key);
  let namuTitles = namuTitlesFrom(results);
  if (!namuTitles.length) {
    // 나무위키 문서가 안 잡혔으면 한 번 더
    const more = await daumWebSearch(`${query} 나무위키`, key);
    results = results.concat(more);
    namuTitles = namuTitlesFrom(results);
  }
  return {
    namuTitles,
    origTitles: originalTitlesFrom(results, song),
    text: compact(results.map((r) => `${r.title} ${r.contents}`).join(' ')),
  };
}

/**
 * 직접 검색 (셋리스트·검색 탭)
 * - LRCLIB에 검색어 그대로
 * - 검색어에 한글이 있고 카카오 키가 있으면: 다음 검색으로 원제(三文小説 등)를 알아내서 LRCLIB에 한 번 더
 * 반환: { list, origTitles }
 */
export async function smartSearch(q, song = null) {
  const direct = searchByQuery(q).catch(() => []);
  // 한국어 곡은 LRCLIB에 없는 경우가 많아서 FLO 일반 가사도 같이 (싱크는 [싱크 따기]로)
  const floP = /[가-힣]/.test(q) ? floSearchList(q).catch(() => []) : Promise.resolve([]);
  let origTitles = [];
  const key = /[가-힣]/.test(q) ? await getKakaoKey() : '';
  if (key) {
    try {
      const results = await daumWebSearch(q, key);
      const fromNamu = namuTitlesFrom(results).filter((t) => !/[가-힣]/.test(t)).map((t) => t.replace(/\([^)]*\)\s*$/, '').trim());
      const fromText = originalTitlesFrom(results, { artist: song?.artist || '' });
      origTitles = [...new Set([...fromNamu, ...fromText])].slice(0, 3);
    } catch { /* 다음 검색 실패 → LRCLIB 결과만 */ }
  }
  const extra = await Promise.all(origTitles.map((t) => searchByQuery(t).catch(() => [])));
  const all = dedupe([...(await direct), ...extra.flat()]);
  const flo = await floP;
  // 1) 원제가 제목에 들어간 것  2) 검색어에 곡 제목이 들어간 것  3) 싱크 있는 것  순
  const qc = compact(q);
  const hit = (c) => Number(origTitles.some((t) => String(c.trackName || '').includes(t)));
  const titleHit = (c) => {
    const t = compact(String(c.trackName || '').replace(/\([^)]*\)/g, ''));
    return Number(t.length >= 2 && (qc.includes(t) || t.includes(qc)));
  };
  const merged = [...all, ...flo];
  merged.sort((a, b) => hit(b) - hit(a) || titleHit(b) - titleHit(a) || Number(!!b.syncedLyrics) - Number(!!a.syncedLyrics));
  return { list: merged, origTitles };
}
