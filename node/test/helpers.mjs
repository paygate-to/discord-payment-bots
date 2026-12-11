// Test helpers: a fake PayGate API (routes by path) and a key pair that signs callbacks like PayGate.to.
import { generateKeyPairSync, sign } from 'node:crypto';
import { PayGate } from 'paygate-to';

export const API = 'api-test8585859-0123456789abcdef01234567.paygate.to';
export const CHECKOUT = 'checkout.example8585859.com';
export const CALLBACK = 'https://bot.example8585859.com/paygate/callback';
export const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const PEM = publicKey.export({ type: 'spki', format: 'pem' });

/** Fake fetch answering by path: routes['/crypto/btc/info.php'] = (url, init) => body | { status, body }. */
export class FakeApi {
  constructor(routes = {}) {
    this.routes = { ...DEFAULT_ROUTES, ...routes };
    this.requests = [];
    this.fetch = this.fetch.bind(this);
  }

  async fetch(url, init = {}) {
    this.requests.push({ url, ...init });
    const path = new URL(url).pathname;
    const route = this.routes[path];
    if (!route) throw new Error(`No fake route for ${path}`);
    let out = await route(new URL(url), init);
    if (!(out && typeof out === 'object' && 'status' in out && 'body' in out && Object.keys(out).length === 2)) out = { status: 200, body: out };
    const body = typeof out.body === 'string' ? out.body : JSON.stringify(out.body);
    return { status: out.status, text: async () => body };
  }

  paths() {
    return this.requests.map((r) => new URL(r.url).pathname);
  }

  last(path) {
    return [...this.requests].reverse().find((r) => new URL(r.url).pathname === path);
  }
}

export const DEFAULT_ROUTES = {
  '/control/convert.php': (url) => ({ status: 'success', value_coin: (Number(url.searchParams.get('value')) * 1.1).toFixed(2), exchange_rate: '1.1' }),
  '/control/wallet.php': (url) => ({
    address_in: 'enc%2BAddr%3D%3D',
    polygon_address_in: '0xPolygonIn',
    callback_url: url.searchParams.get('callback'),
    ipn_token: 'ipn%3D',
  }),
  '/crypto/info.php': () => ({
    btc: { coin: 'Bitcoin', ticker: 'btc', minimum_transaction_coin: '0.00008', logo: '' },
    ltc: { coin: 'Litecoin', ticker: 'ltc', minimum_transaction_coin: '0.002', logo: '' },
    trc20: { usdt: { coin: 'Tether', ticker: 'usdt', minimum_transaction_coin: '5', logo: '' } },
    polygon: { usdc: { coin: 'USD Coin', ticker: 'usdc', minimum_transaction_coin: '1', logo: '' } },
  }),
  '/crypto/btc/convert.php': (url) => ({ value_coin: (Number(url.searchParams.get('value')) / 50000).toFixed(8), exchange_rate: '0.00002' }),
  '/crypto/trc20/usdt/convert.php': (url) => ({ value_coin: url.searchParams.get('value'), exchange_rate: '1' }),
  '/crypto/btc/wallet.php': (url) => ({ address_in: 'bc1qdeposit', callback_url: url.searchParams.get('callback'), ipn_token: 'ipnbtc' }),
  '/crypto/trc20/usdt/wallet.php': (url) => ({ address_in: 'TDeposit', callback_url: url.searchParams.get('callback'), ipn_token: 'ipnusdt' }),
  '/crypto/btc/qrcode.php': (url) => ({ qr_code: 'iVBORw0KGgo=', payment_uri: `bitcoin:${url.searchParams.get('address')}?amount=${url.searchParams.get('amount')}` }),
  '/crypto/trc20/usdt/qrcode.php': (url) => ({ qr_code: 'iVBORw0KGgo=', payment_uri: url.searchParams.get('address') }),
  '/crypto/btc/info.php': () => ({ coin: 'Bitcoin', minimum: '0.00008', prices: { USD: '50000', EUR: '45000' } }),
  '/crypto/ltc/info.php': () => ({ coin: 'Litecoin', minimum: '0.002', prices: { USD: '100', EUR: '90' } }),
  '/crypto/trc20/usdt/info.php': () => ({ coin: 'Tether', minimum: '5', prices: { USD: '1', EUR: '0.9' } }),
  '/crypto/btc/fees.php': () => ({ status: 'success', estimated_cost: '0.00002', estimated_cost_currency: { USD: '1.00', EUR: '0.90' } }),
  '/crypto/multi-hosted-wallet.php': (url, init) => ({ payment_token: 'tok%2B%3D', callback_url: JSON.parse(init.body).callback, ipn_token: 'ipnhosted' }),
};

/** A PayGate client on the fake API whose callbacks are checked against the test key. */
export function testClient(api) {
  return new PayGate({ apiDomain: API, checkoutDomain: CHECKOUT, fetch: api.fetch, retries: 0, callbacks: { keys: { v1: PEM } } });
}

/**
 * A signed callback request for a payment, as PayGate.to sends it: the registered callback URL
 * (with payment and token) followed by PayGate.to's parameters.
 */
export function callbackRequest(registered, params, { signature, keyId = 'v1' } = {}) {
  const query = registered.slice(registered.indexOf('?') + 1) + '&' + new URLSearchParams(params).toString();
  const base = registered.slice(0, registered.indexOf('?'));
  const sig = signature ?? sign('sha256', Buffer.from(`${base}?${query}`), privateKey).toString('base64');
  return { url: `${new URL(base).pathname}?${query}`, headers: { 'x-paygate-signature': sig, 'x-paygate-key-id': keyId } };
}

/** The callback URL a payment was registered with (from the fake API's requests). */
export function registeredCallback(api, payment) {
  for (const request of [...api.requests].reverse()) {
    const url = new URL(request.url);
    const callback = url.searchParams.get('callback') ?? (request.body ? JSON.parse(request.body).callback : null);
    if (callback && callback.includes(`payment=${payment.id}`)) return callback;
  }
  throw new Error('callback not found');
}

export const quietLogger = { errors: [], error(...args) { this.errors.push(args); } };
