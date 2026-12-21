// Content script (the extension's isolated world) on web pages: passes payment requests from the
// page (provider.js) to the extension and the answers back, and turns clicks on payment links --
// truenorth:... and the tncoin.xyz web wallet's /wallet/#truenorth:... -- into the same request, so
// "Pay with NORTH" buttons open the extension when it's installed and work as plain links when not.
const TAG = 'truenorth-wallet';

// In a frame, the top page's origin as the browser reports it (this isolated world's own view, which
// the page's scripts can't change), so the approval window can say whose page the frame is in.
const topOrigin = () => (window === window.top ? null : (location.ancestorOrigins?.[location.ancestorOrigins.length - 1] ?? 'unknown'));

function ask(id, uri) {
  chrome.runtime.sendMessage({ type: 'payment-request', id, uri, top: topOrigin() }).catch(() => {
    answer(id, null, { code: -32603, message: 'The wallet extension could not be reached.' });
  });
}

function answer(id, result, error) {
  window.postMessage({ source: TAG, dir: 'to-page', id, result, error }, window.location.origin);
}

// from the page
window.addEventListener('message', (e) => {
  if (e.source !== window || !e.data || e.data.source !== TAG || e.data.dir !== 'to-extension') return;
  const { id, uri } = e.data;
  if (typeof id !== 'string' || typeof uri !== 'string' || uri.length > 2000) return;
  // the page could post here directly, skipping provider.js: check the user just acted, here too
  if (!navigator.userActivation?.isActive) {
    answer(id, null, { code: -32602, message: 'requestPayment must be called from a click or key press' });
    return;
  }
  ask(id, uri);
});

// answers from the approval window, for requests from this frame
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== 'payment-answer') return;
  if (msg.id.startsWith('link-')) return;   // a link click: nobody on the page is waiting
  answer(msg.id, msg.result || null, msg.error || null);
});

// payment links: truenorth:... and https://(www.)tncoin.xyz/(fr/)wallet/#truenorth:...
const WEB_WALLET = /^https:\/\/(www\.)?tncoin\.xyz\/(fr\/)?wallet\/#(truenorth:.+)$/i;
document.addEventListener('click', (e) => {
  if (!e.isTrusted || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
  if (!a) return;
  const href = a.href;
  const uri = /^truenorth:/i.test(href) ? href : WEB_WALLET.exec(href)?.[3];
  if (!uri || uri.length > 2000) return;   // the same limit as requests from the page
  e.preventDefault();
  ask(`link-${Date.now()}`, uri);
}, true);
