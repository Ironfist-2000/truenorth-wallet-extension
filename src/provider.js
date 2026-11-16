// Runs in web pages' own JavaScript world (content script, world MAIN) and gives sites one call:
//
//   const { txid } = await window.truenorth.requestPayment('truenorth:north1z…?amount=12.5&label=Shop');
//   // or requestPayment({ address, amount: '12.5', label, message })
//
// The extension opens its approval window; the promise resolves with the payment's transaction id,
// or rejects with an Error whose code is 4001 (the user declined), 4100 (another request is open in
// this tab), -32602 (bad request) or -32603 (the wallet failed). Only a call made while handling a
// user's click or key press is accepted, so a page can't open windows on its own. Sites learn
// nothing else: no addresses, no balances.
(() => {
  if (window.truenorth) return;
  const TAG = 'truenorth-wallet';
  let next = 1;
  const waiting = new Map();

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.source !== TAG || e.data.dir !== 'to-page') return;
    const w = waiting.get(e.data.id);
    if (!w) return;
    waiting.delete(e.data.id);
    if (e.data.result) w.resolve(Object.freeze({ txid: e.data.result.txid }));
    else w.reject(Object.assign(new Error(e.data.error.message), { code: e.data.error.code }));
  });

  function requestPayment(request) {
    return new Promise((resolve, reject) => {
      if (!navigator.userActivation?.isActive) {
        reject(Object.assign(new Error('requestPayment must be called from a click or key press'), { code: -32602 }));
        return;
      }
      let uri;
      if (typeof request === 'string') {
        uri = request;
      } else if (request && typeof request === 'object' && typeof request.address === 'string') {
        const p = new URLSearchParams();
        if (request.amount !== undefined && request.amount !== null && request.amount !== '') p.set('amount', String(request.amount));
        if (request.label) p.set('label', String(request.label));
        if (request.message) p.set('message', String(request.message));
        const q = p.toString().replace(/\+/g, '%20');
        uri = `truenorth:${request.address}${q ? '?' + q : ''}`;
      } else {
        reject(Object.assign(new Error('requestPayment takes a truenorth: payment link or { address, amount, label, message }'), { code: -32602 }));
        return;
      }
      const id = `${Date.now()}-${next++}`;
      waiting.set(id, { resolve, reject });
      window.postMessage({ source: TAG, dir: 'to-extension', id, uri }, window.location.origin);
    });
  }

  Object.defineProperty(window, 'truenorth', {
    value: Object.freeze({ isTrueNorthWallet: true, requestPayment }),
    writable: false, configurable: false,
  });
  window.dispatchEvent(new Event('truenorth#initialized'));
})();
