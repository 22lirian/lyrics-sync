// 숨김 문서가 띄운 보이지 않는 나무위키 iframe 안에서만 동작
// (사용자가 직접 보는 나무위키 탭에서는 아무것도 하지 않음)
(() => {
  if (window.top === window) return;
  const ext = `chrome-extension://${chrome.runtime.id}`;
  const ao = location.ancestorOrigins;
  if (!ao || !ao.length || ao[0] !== ext) return;
  const reqId = window.name;
  if (!reqId || !reqId.startsWith('sslv-')) return;

  async function namuPageExtract() {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const t0 = Date.now();
    let kind = null;
    while (Date.now() - t0 < 15000) {
      const txt = document.body?.innerText || '';
      const title = document.title || '';
      if (/just a moment|잠시만 기다리|attention required/i.test(title)) kind = 'challenge';
      else if (location.pathname.startsWith('/Search')) {
        if (/처리 시간|검색 결과가 없|찾는 문서가 없나요/.test(txt)) kind = 'search';
      } else if (/해당 문서를 찾을 수 없습니다/.test(txt)) kind = 'missing';
      else if (/최근 수정 시각/.test(txt)) kind = 'doc';
      if (kind && kind !== 'challenge') break;
      await sleep(300);
    }
    if (!kind) return { kind: 'timeout' };
    if (kind !== 'doc' && kind !== 'search') return { kind };

    await sleep(400);
    const root = document.querySelector('article') || document.body;

    if (kind === 'search') {
      const results = [];
      const seen = new Set();
      for (const a of root.querySelectorAll('a[href^="/w/"]')) {
        const text = a.innerText.trim();
        if (!text || text.includes('문서로 가기') || text.includes('\n')) continue;
        const href = a.getAttribute('href').split('#')[0];
        if (seen.has(href)) continue;
        seen.add(href);
        let p = a;
        for (let k = 0; k < 6 && p.parentElement; k++) {
          p = p.parentElement;
          if (p.innerText.length > text.length + 20) break;
        }
        let title = text;
        try { title = decodeURIComponent(href.slice(3)); } catch { /* 그대로 */ }
        results.push({ title, snippet: p.innerText.replace(text, '').trim().slice(0, 300) });
      }
      return { kind, results };
    }

    // 문서: 접힌 영역 펼치고, 후리가나(ruby) 제거 후 텍스트 수집
    document.querySelectorAll('details').forEach((d) => { d.open = true; });
    await sleep(500);
    document.querySelectorAll('rt, rp').forEach((e) => e.remove());

    // 화면에 그려지지 않는 곳(숨김 문서 안 iframe)에서는 innerText가 줄바꿈 없이 한 줄로 나옴
    // → HTML 구조(<br>, 블록 요소)로 직접 줄을 나눔
    const domLines = (node) => {
      const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DETAILS|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|SUMMARY|TABLE|TBODY|THEAD|TFOOT|TR|TD|TH|UL)$/;
      const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|RT|RP|SVG|BUTTON)$/i;
      let out = '';
      const walk = (n) => {
        if (n.nodeType === 3) { out += n.nodeValue.replace(/\s+/g, ' '); return; }
        if (n.nodeType !== 1) return;
        const tag = n.tagName;
        if (SKIP.test(tag)) return;
        if (tag === 'BR') { out += '\n'; return; }
        const block = BLOCK.test(tag);
        if (block) out += '\n';
        for (const c of n.childNodes) walk(c);
        if (block) out += '\n';
      };
      walk(node);
      return out.split('\n').map((x) => x.trim()).filter(Boolean);
    };
    let lines = root.innerText.split('\n');
    if (lines.filter((x) => x.trim()).length < 20) lines = domLines(root);
    return {
      kind,
      title: document.title.replace(/\s*-\s*나무위키\s*$/, '').trim(),
      lines,
    };
  }
  namuPageExtract()
    .then((result) => chrome.runtime.sendMessage({ type: 'namu-frame', reqId, result }))
    .catch((e) => chrome.runtime.sendMessage({ type: 'namu-frame', reqId, result: { kind: 'error', message: String(e) } }));
})();
