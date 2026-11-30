// 아무 사이트 주소에서 가사 뽑기 (가사 블로그, 번역 블로그 등)
// 서버가 HTML을 그려주는 페이지만 가능 (자바스크립트로 그리는 페이지는 못 읽음)
import { extractUnits, hangulRatio } from './namu.js';
import { htmlToLines } from './vocaro.js';

/** 페이지 제목 (og:title 우선) */
export function pageTitle(html = '') {
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
  const t = og ? og[1] : (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '';
  return t.replace(/\s+/g, ' ').trim();
}

/** 본문 후보만 남기기 (메뉴·머리말·꼬리말 제거) */
function mainHtml(html = '') {
  let h = html.replace(/<(script|style|noscript|svg|nav|header|footer|aside|form)[\s\S]*?<\/\1>/gi, '\n');
  const art = h.match(/<article[\s\S]*?<\/article>/i);
  if (art) h = art[0];
  return h;
}

const looksLikeLyric = (s) =>
  s.length >= 1 && s.length <= 80 && !/https?:\/\/|www\.|©|copyright|댓글|공감|구독|로그인|카테고리|태그|이전글|다음글|좋아요/i.test(s);

/**
 * 가사만 있는 페이지: 가사처럼 보이는 짧은 줄이 가장 길게 이어진 구간
 */
export function plainLyricsBlock(lines = []) {
  let best = [];
  let cur = [];
  for (const l of lines) {
    if (looksLikeLyric(l)) cur.push(l);
    else {
      if (cur.length > best.length) best = cur;
      cur = [];
    }
  }
  if (cur.length > best.length) best = cur;
  return best.length >= 8 ? best : [];
}

/**
 * HTML → { title, units?, plain? }
 *   units: 원문/번역 짝 (번안 포함 가사)
 *   plain: 가사 줄만
 */
// 가사 사이트별 가사 칸 (있으면 그 칸만 읽음)
const SITE_BOXES = [
  /<p id="Lyric"[^>]*>([\s\S]*?)<\/p>/i, // J-Lyric
  /<div id="kashi_area"[^>]*>([\s\S]*?)<\/div>/i, // 歌ネット
  /<div class="hiragana"[^>]*>([\s\S]*?)<\/div>/i, // UtaTen (후리가나는 htmlToLines에서 뺌)
  /<div id="lyrics"[^>]*>([\s\S]*?)<\/div>/i, // KeyTube 등
];

/** 알려진 가사 사이트면 가사 칸의 줄들, 아니면 null */
export function siteLyricLines(html = '') {
  for (const re of SITE_BOXES) {
    const m = html.match(re);
    if (!m) continue;
    const lines = htmlToLines(m[1].replace(/\r?\n/g, '<br>'));
    if (lines.length >= 6) return lines;
  }
  return null;
}

export function extractFromHtml(html = '') {
  const title = pageTitle(html);
  const site = siteLyricLines(html);
  if (site) {
    const units = extractUnits(site);
    if (units.length >= 4) return { title, units, lines: site };
    return { title, plain: site, lines: site };
  }
  const lines = htmlToLines(mainHtml(html));
  const units = extractUnits(lines);
  if (units.length >= 4) return { title, units, lines };
  const plain = plainLyricsBlock(lines);
  if (plain.length) return { title, plain, lines };
  return { title, lines };
}

export { hangulRatio };
