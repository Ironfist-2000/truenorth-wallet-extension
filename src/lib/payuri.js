// TrueNorth payment links: `truenorth:<address>?amount=12.5&label=Shop&message=Order%2042`.
// Follows TrueNorth's doc/payment-uri.md (BIP 321 with the `truenorth:` scheme and amounts in
// NORTH, up to 8 decimals); scripts/test-payuri.mjs runs its test vectors.
import { scriptFromAddress, formatNorth, MIETTES_PER_NORTH } from './northtx.js';
import { NETWORKS } from './northkeys.js';

const MAX_MONEY = 10_000_000_000n * MIETTES_PER_NORTH;   // src/consensus/amount.h
const SINGLE = ['amount', 'label', 'message'];

// The amount, in miettes, from a URI's amount value: digits, optionally "." and 1-8 more digits;
// no sign, exponent, grouping or locale formats; greater than zero and at most MAX_MONEY.
function parseAmount(value) {
  if (!/^\d+(\.\d{1,8})?$/.test(value)) throw new Error('The amount in this payment link is not valid.');
  const [whole, frac = ''] = value.split('.');
  const miettes = BigInt(whole) * MIETTES_PER_NORTH + BigInt(frac.padEnd(8, '0'));
  if (miettes <= 0n || miettes > MAX_MONEY) throw new Error('The amount in this payment link is not valid.');
  return miettes;
}

function decode(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new Error('This payment link is damaged (bad %-encoding).');
  }
}

/**
 * Reads a payment link. Returns { address, amount (miettes, or null), label, message }, or throws
 * an Error whose message can be shown as is. label and message are untrusted text: show them as
 * plain text only.
 */
export function parsePaymentUri(text, net = NETWORKS.main) {
  const uri = String(text).trim();
  const m = /^truenorth:([^?]*)(?:\?(.*))?$/is.exec(uri);
  if (!m) throw new Error('This is not a TrueNorth payment link (it should start with truenorth:).');
  const rawAddress = decode(m[1]);
  if (!rawAddress) throw new Error('This payment link has no address.');
  if (/[a-z]/.test(rawAddress) && /[A-Z]/.test(rawAddress)) throw new Error('The address in this payment link is not valid.');
  const address = rawAddress.toLowerCase();
  try {
    scriptFromAddress(address, net);
  } catch (e) {
    throw new Error(/network|TrueNorth|test network/.test(e.message)
      ? 'This payment link is for a different network.'
      : `The address in this payment link can't be paid: ${e.message}`);
  }
  const out = { address, amount: null, label: null, message: null };
  const seen = new Set();
  for (const param of (m[2] ?? '').split('&')) {
    if (!param) continue;
    const eq = param.indexOf('=');
    const key = decode(eq < 0 ? param : param.slice(0, eq)).toLowerCase();
    const value = eq < 0 ? '' : decode(param.slice(eq + 1));
    if (SINGLE.includes(key)) {
      if (seen.has(key)) throw new Error(`This payment link gives "${key}" more than once.`);
      seen.add(key);
      if (key === 'amount') out.amount = parseAmount(value);
      else out[key] = value;
    } else if (key.startsWith('req-')) {
      throw new Error('This payment link needs a feature this wallet doesn\'t have, so it can\'t be paid here.');
    }
    // anything else is ignored, as the spec says
  }
  return out;
}

/** Writes a payment link. amount is in miettes (or null for "sender chooses"). */
export function formatPaymentUri({ address, amount = null, label = '', message = '' }, net = NETWORKS.main) {
  const addr = String(address).trim().toLowerCase();
  scriptFromAddress(addr, net);                   // throws if it isn't an address for this network
  const params = [];
  if (amount !== null && amount !== undefined && amount !== '') {
    const miettes = BigInt(amount);
    if (miettes <= 0n || miettes > MAX_MONEY) throw new Error('Enter an amount greater than zero.');
    params.push('amount=' + formatNorth(miettes));
  }
  if (label) params.push('label=' + encodeURIComponent(label));
  if (message) params.push('message=' + encodeURIComponent(message));
  return `truenorth:${addr}` + (params.length ? '?' + params.join('&') : '');
}

/** The same link in QR's compact form: scheme and (bech32) address in capitals, the rest as is. */
export function qrPaymentUri(uri) {
  const q = uri.indexOf('?');
  const head = q < 0 ? uri : uri.slice(0, q);
  return head.toUpperCase() + (q < 0 ? '' : uri.slice(q));
}
