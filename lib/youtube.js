// 유튜브 영상 설명란의 가사
// 공개된 영상 페이지 HTML 안의 영상 정보(제목, 채널, 길이, 설명)만 읽음
// (댓글·자막은 유튜브 내부 API나 인증 토큰이 필요해서 지원하지 않음)
import { extractUnits } from './namu.js';

/** 유튜브 주소 → 영상 id */
export function parseYouTubeUrl(text = '') {
  const t = String(text).trim();
  const m =
    t.match(/(?:youtube\.com|music\.youtube\.com)\/watch\?[^#\s]*\bv=([\w-]{11})/i) ||
    t.match(/youtu\.be\/([\w-]{11})/i) ||
    t.match(/youtube\.com\/(?:shorts|embed|live)\/([\w-]{11})/i);
  return m ? m[1] : null;
}

/** HTML 안의 `marker = {...}` JSON을 괄호 짝 맞춰서 꺼내기 */
export function grabJson(html, marker) {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  const s = html.indexOf('{', i);
  if (s < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let k = s; k < html.length; k++) {
    const c = html[k];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(html.slice(s, k + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

// 설명란에서 가사가 아닌 줄 (링크, 크레딧, 공지, 해시태그 등)
const NOT_LYRIC = /https?:\/\/|www\.|@\w|#\S|[◆◇■□▼▲▶►☆★※📅🎫🎵🎶🔗]|^[【\[(（『「].*[】\])）』」]$|\s[-–—]\s|[:：]\s*\S|\bver\.?\b|\b(streaming|download|twitter|instagram|tiktok|official|illust\w*|mix(ing)?|master(ing)?|vocals?|lyrics?|subscribe)\b|公式|チケット|配信|作詞|作曲|編曲|music\s*&|구독|좋아요|알림/i;

/**
 * 설명란 → { units } (원문/번역 짝) 또는 { plain } (가사 줄)
 * 빈 줄은 절 구분이라 건너뛰고, 가사가 아닌 줄을 만나면 구간이 끊김. 가장 긴 구간을 가사로
 */
export function descriptionLyrics(desc = '') {
  const lines = String(desc).replace(/\r\n?/g, '\n').split('\n').map((s) => s.trim());
  const units = extractUnits(lines.filter(Boolean));
  if (units.length >= 4) return { units };
  let best = [];
  let cur = [];
  for (const l of lines) {
    if (!l) continue;
    if (l.length > 80 || NOT_LYRIC.test(l)) {
      if (cur.length > best.length) best = cur;
      cur = [];
      continue;
    }
    cur.push(l);
  }
  if (cur.length > best.length) best = cur;
  return best.length >= 8 ? { plain: best } : {};
}

/** 영상 제목에서 곡 제목 후보 (『サリシノハラ』, 【MV】 같은 꾸밈 제거) */
export function titleFromVideo(title = '') {
  const quoted = title.match(/[『「]\s*([^』」]+?)\s*[』」]/);
  if (quoted) return quoted[1];
  return title
    .replace(/[【\[(（《][^】\])）》]*[】\])）》]/g, ' ')
    .replace(/\b(MV|M\/V|PV|Official|Music Video|歌ってみた|cover|lyrics?)\b/gi, ' ')
    .split(/\s[\/／|｜-]\s/)[0]
    .replace(/\s+/g, ' ')
    .trim();
}

/** 영상 정보 */
export async function youtubeVideo(id) {
  const r = await fetch(`https://www.youtube.com/watch?v=${id}&hl=ko`, { credentials: 'omit' });
  if (!r.ok) throw new Error(`YouTube ${r.status}`);
  const html = await r.text();
  const pr = grabJson(html, 'var ytInitialPlayerResponse') || grabJson(html, 'ytInitialPlayerResponse =');
  const vd = pr?.videoDetails;
  if (!vd) throw new Error('영상 정보를 못 읽었어요');
  return {
    id,
    title: vd.title || '',
    author: vd.author || '',
    duration: parseInt(vd.lengthSeconds, 10) || 0,
    description: vd.shortDescription || '',
  };
}
