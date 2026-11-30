// 백그라운드 엔진의 요청으로 나무위키 iframe을 열고 닫음
// 텍스트 추출은 iframe 안의 content script(namu-frame.js)가 하고 결과를 엔진으로 바로 보냄
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'offscreen-open') {
    const f = document.createElement('iframe');
    f.name = msg.reqId; // namu-frame.js가 요청을 구분하는 이름
    f.dataset.req = msg.reqId;
    f.setAttribute('sandbox', 'allow-scripts allow-same-origin'); // 프레임버스터·팝업 차단
    f.style.cssText = 'width:1100px;height:900px;border:0;';
    f.src = msg.url;
    document.body.appendChild(f);
  } else if (msg?.type === 'offscreen-close') {
    document.querySelector(`iframe[data-req="${CSS.escape(msg.reqId)}"]`)?.remove();
  }
});
