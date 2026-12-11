// Core behaviour shared by paygate-telegram and paygate-discord.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { InvalidArgumentError, JsonFileStore, PayGateBot, networkOf } from '../dist/esm/index.js';
import { CALLBACK, FakeApi, SECRET, callbackRequest, quietLogger, registeredCallback, testClient } from './helpers.mjs';

const WALLETS = { card: '0xCardUsdc', btc: 'bc1qmine', evm: '0xEvmMine', trc20: 'TMine' };

function setup(routes = {}, options = {}) {
  const api = new FakeApi(routes);
  const bot = new PayGateBot({ apiDomain: 'unused.example8585859.com', callbackUrl: CALLBACK, secret: SECRET, wallets: WALLETS, paygate: testClient(api), logger: quietLogger, ...options });
  const events = [];
  for (const name of ['paid', 'underpaid', 'pending', 'transaction']) {
    bot.on(name, (payment, event) => events.push({ name, status: payment.status, txid: event.txid, valueFiat: event.valueFiat }));
  }
  return { api, bot, events };
}

async function pay(api, bot, payment, params, options) {
  return bot.handleCallback(callbackRequest(registeredCallback(api, payment), params, options));
}

test('options are validated', () => {
  const base = { apiDomain: 'api.example8585859.com', callbackUrl: CALLBACK, secret: SECRET, wallets: WALLETS };
  assert.throws(() => new PayGateBot({ ...base, callbackUrl: 'https://bot.example/cb?x=1' }), InvalidArgumentError);
  assert.throws(() => new PayGateBot({ ...base, callbackUrl: 'not a url' }), InvalidArgumentError);
  assert.throws(() => new PayGateBot({ ...base, secret: 'short' }), InvalidArgumentError);
  assert.throws(() => new PayGateBot({ ...base, tolerance: { card: 1.5 } }), InvalidArgumentError);
  assert.throws(() => new PayGateBot({ ...base, tolerance: { crypto: 0 } }), InvalidArgumentError);
  assert.throws(() => new PayGateBot({ ...base, apiDomain: 'api.paygate.to' }), InvalidArgumentError);
  assert.throws(() => new PayGateBot(base).on('done', () => {}), /Unknown event/);
});

test('coins map to their network wallet', () => {
  assert.equal(networkOf('btc'), 'btc');
  assert.equal(networkOf('bch'), 'bitcoincash');
  assert.equal(networkOf('eth'), 'evm');
  assert.equal(networkOf('erc20/usdt'), 'evm');
  assert.equal(networkOf('arbitrum_usdc.e'), 'evm');
  assert.equal(networkOf('sol_usdc'), 'solana');
  assert.equal(networkOf('trc20_usdt'), 'trc20');
  assert.equal(networkOf('trx'), 'trc20');
  assert.equal(networkOf('ton_usdt'), 'ton');
  assert.equal(networkOf('xrp'), 'xrp');
});

test('card payment: wallet, link and stored payment', async () => {
  const { api, bot } = setup();
  const payment = await bot.createCardPayment({ amount: '9.99', currency: 'eur', email: 'buyer@example8585859.com', metadata: { chatId: 42 } });
  assert.equal(payment.method, 'card');
  assert.equal(payment.status, 'pending');
  assert.equal(payment.currency, 'EUR');
  assert.equal(payment.expectedUsd, '10.99');
  assert.match(payment.id, /^[0-9a-f]{16}$/);
  assert.equal(payment.url, `https://checkout.example8585859.com/pay.php?address=enc%2BAddr%3D%3D&amount=9.99&email=buyer%40example8585859.com&currency=EUR&domain=checkout.example8585859.com`);
  const wallet = api.last('/control/wallet.php');
  assert.equal(new URL(wallet.url).searchParams.get('address'), '0xCardUsdc');
  const callback = new URL(new URL(wallet.url).searchParams.get('callback'));
  assert.equal(callback.origin + callback.pathname, CALLBACK);
  assert.equal(callback.searchParams.get('payment'), payment.id);
  assert.match(callback.searchParams.get('token'), /^[0-9a-f]{64}$/);
  assert.deepEqual((await bot.getPayment(payment.id)).metadata, { chatId: 42 });
});

test('card payment with a provider and input checks', async () => {
  const { bot } = setup();
  const payment = await bot.createCardPayment({ amount: 25, email: 'a@example8585859.com', provider: 'stripe' });
  assert.match(payment.url, /^https:\/\/checkout\.example8585859\.com\/process-payment\.php\?address=enc%2BAddr%3D%3D&amount=25&provider=stripe&/);
  await assert.rejects(bot.createCardPayment({ amount: '0', email: 'a@b.co' }), InvalidArgumentError);
  await assert.rejects(bot.createCardPayment({ amount: '1e3', email: 'a@b.co' }), InvalidArgumentError);
  await assert.rejects(bot.createCardPayment({ amount: '5', currency: 'dollars', email: 'a@b.co' }), InvalidArgumentError);
  await assert.rejects(bot.createCardPayment({ amount: '5', email: '' }), /email/);
  const { bot: noCard } = setup({}, { wallets: { btc: 'bc1q' } });
  await assert.rejects(noCard.createCardPayment({ amount: '5', email: 'a@b.co' }), /wallets\.card/);
});

test('card callback: paid once at 60% of the USD price, repeats ignored', async () => {
  const { api, bot, events } = setup();
  const payment = await bot.createCardPayment({ amount: '100', currency: 'USD', email: 'a@example8585859.com' });
  assert.equal(payment.expectedUsd, '100');
  const ok = await pay(api, bot, payment, { value_coin: '61.5', coin: 'polygon_usdc', txid_in: '0xT1', txid_out: '0xO1', address_in: '0xPolygonIn' });
  assert.deepEqual(ok, { status: 200, body: 'ok' });
  const stored = await bot.getPayment(payment.id);
  assert.equal(stored.status, 'paid');
  assert.equal(stored.receivedFiat, '61.5');
  assert.ok(stored.paidAt > 0);
  assert.deepEqual(events.map((e) => e.name), ['transaction', 'paid']);

  assert.deepEqual(await pay(api, bot, payment, { value_coin: '61.5', coin: 'polygon_usdc', txid_in: '0xT1' }), { status: 200, body: 'ok' });
  await pay(api, bot, payment, { value_coin: '5', coin: 'polygon_usdc', txid_in: '0xT2' });
  assert.deepEqual(events.map((e) => e.name), ['transaction', 'paid', 'transaction'], 'a paid payment stays paid, no second paid event');
  assert.equal((await bot.getPayment(payment.id)).receivedFiat, '66.5');
});

test('card callback: underpaid, then paid by a second transaction; other coins are not counted', async () => {
  const { api, bot, events } = setup();
  const payment = await bot.createCardPayment({ amount: '100', email: 'a@example8585859.com' });
  await pay(api, bot, payment, { value_coin: '30', coin: 'polygon_usdc', txid_in: 'a' });
  assert.equal((await bot.getPayment(payment.id)).status, 'underpaid');
  await pay(api, bot, payment, { value_coin: '1', coin: 'btc', txid_in: 'b' });
  const afterBtc = await bot.getPayment(payment.id);
  assert.equal(afterBtc.receivedFiat, '30');
  assert.match(afterBtc.notes[0], /not counted/);
  await pay(api, bot, payment, { value_coin: '30.00', coin: 'polygon_usdt', txid_in: 'c' });
  assert.equal((await bot.getPayment(payment.id)).status, 'paid');
  assert.deepEqual(events.filter((e) => e.name !== 'transaction').map((e) => e.name), ['underpaid', 'underpaid', 'paid']);
});

test('forged, tampered and foreign callbacks are refused', async () => {
  const { api, bot, events } = setup();
  const payment = await bot.createCardPayment({ amount: '10', email: 'a@example8585859.com' });
  const registered = registeredCallback(api, payment);
  const params = { value_coin: '1000', coin: 'polygon_usdc', txid_in: 'x' };

  assert.equal((await bot.handleCallback(callbackRequest(registered, params, { signature: 'AAAA' }))).status, 403);
  const tampered = callbackRequest(registered, params);
  tampered.url = tampered.url.replace('value_coin=1000', 'value_coin=100000');
  assert.equal((await bot.handleCallback(tampered)).status, 403);
  const unsigned = callbackRequest(registered, params);
  delete unsigned.headers['x-paygate-signature'];
  assert.match((await bot.handleCallback(unsigned)).body, /signature_absent/);

  // A correctly signed callback for a URL this bot never issued (wrong token).
  const foreign = `${CALLBACK}?payment=${payment.id}&token=${'0'.repeat(64)}`;
  assert.deepEqual(await bot.handleCallback(callbackRequest(foreign, params)), { status: 403, body: 'invalid payment token' });
  assert.equal(events.length, 0);
  assert.equal((await bot.getPayment(payment.id)).status, 'pending');
});

test('unknown payment and incomplete callbacks', async () => {
  const { api, bot } = setup();
  const payment = await bot.createCardPayment({ amount: '10', email: 'a@example8585859.com' });
  const other = setup();
  assert.deepEqual(await other.bot.handleCallback(callbackRequest(registeredCallback(api, payment), { value_coin: '10', coin: 'polygon_usdc', txid_in: 't' })), { status: 404, body: 'unknown payment' });
  assert.equal((await pay(api, bot, payment, { coin: 'polygon_usdc', txid_in: 't' })).status, 400);
  assert.equal((await pay(api, bot, payment, { value_coin: '1,5', coin: 'polygon_usdc', txid_in: 't' })).status, 400);
});

test('pending notice: confirming, one pending event, nothing credited', async () => {
  const { api, bot, events } = setup();
  const payment = await bot.createCoinPayment({ coin: 'btc', amount: '50' });
  await pay(api, bot, payment, { value_coin: '0.001', coin: 'btc', txid_in: 'p1', pending: '1' });
  await pay(api, bot, payment, { value_coin: '0.001', coin: 'btc', txid_in: 'p1', pending: '1' });
  const stored = await bot.getPayment(payment.id);
  assert.equal(stored.status, 'confirming');
  assert.equal(stored.transactions.length, 0);
  assert.deepEqual(events.map((e) => e.name), ['pending']);
  await pay(api, bot, payment, { value_coin: '0.001', coin: 'btc', txid_in: 'p1' });
  assert.equal((await bot.getPayment(payment.id)).status, 'paid');
});

test('coin payment: quote, address, QR code and minimum', async () => {
  const { api, bot } = setup();
  const payment = await bot.createCoinPayment({ coin: 'BTC', amount: '50', currency: 'USD', metadata: { userId: 7 } });
  assert.equal(payment.method, 'coin');
  assert.equal(payment.coin, 'btc');
  assert.equal(payment.coinLabel, 'Bitcoin');
  assert.equal(payment.address, 'bc1qdeposit');
  assert.equal(payment.amountCoin, '0.00100000');
  assert.equal(payment.paymentUri, 'bitcoin:bc1qdeposit?amount=0.00100000');
  assert.deepEqual([...bot.qrPng(payment)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(new URL(api.last('/crypto/btc/wallet.php').url).searchParams.get('address'), 'bc1qmine');
  await assert.rejects(bot.createCoinPayment({ coin: 'btc', amount: '1' }), /below the minimum of 0\.00008/);
  await assert.rejects(bot.createCoinPayment({ coin: 'ltc', amount: '10' }), /wallets\.ltc/);
  await assert.rejects(bot.createCoinPayment({ coin: 'doge', amount: '10' }), /wallets\.doge/);
  const { bot: withLtc } = setup({}, { wallets: { ...WALLETS, ltc: 'ltc1q' } });
  await assert.rejects(withLtc.createCoinPayment({ coin: 'xyz_abc', amount: '10' }), /not a supported coin|No payout wallet/);
  assert.deepEqual(Object.keys(await bot.availableCoins()).sort(), ['btc', 'polygon_usdc', 'trc20_usdt']);
});

test('coin payment: the quoted amount is honoured while the rate lock lasts', async () => {
  let price = '50000';
  const routes = { '/crypto/btc/info.php': () => ({ coin: 'Bitcoin', prices: { USD: price } }) };
  const { api, bot, events } = setup(routes);
  const payment = await bot.createCoinPayment({ coin: 'btc', amount: '50' });
  price = '40000'; // the price fell: 0.001 BTC is now worth 40 USD
  await pay(api, bot, payment, { value_coin: '0.001', coin: 'btc', txid_in: 'r1' });
  const stored = await bot.getPayment(payment.id);
  assert.equal(stored.status, 'paid');
  assert.equal(stored.receivedCoin, '0.001');
  assert.equal(stored.receivedFiat, '40');
  assert.equal(events.find((e) => e.name === 'paid').valueFiat, '40');
});

test('coin payment: after the rate lock the payment is valued at the current price', async () => {
  let price = '50000';
  const routes = { '/crypto/btc/info.php': () => ({ coin: 'Bitcoin', prices: { USD: price } }) };
  const { api, bot } = setup(routes, { rateLockMinutes: 0 });
  const payment = await bot.createCoinPayment({ coin: 'btc', amount: '50' });
  await new Promise((r) => setTimeout(r, 5));
  price = '40000';
  await pay(api, bot, payment, { value_coin: '0.001', coin: 'btc', txid_in: 'r1' });
  assert.equal((await bot.getPayment(payment.id)).status, 'underpaid');
  price = '60000';
  await pay(api, bot, payment, { value_coin: '0.0002', coin: 'btc', txid_in: 'r2' });
  const stored = await bot.getPayment(payment.id);
  assert.equal(stored.receivedFiat, '52');
  assert.equal(stored.status, 'paid');
});

test('coin payment: another coin is counted at its value, with a note', async () => {
  const { api, bot } = setup();
  const payment = await bot.createCoinPayment({ coin: 'btc', amount: '50' });
  await pay(api, bot, payment, { value_coin: '49.6', coin: 'trc20_usdt', txid_in: 'u1' });
  const stored = await bot.getPayment(payment.id);
  assert.equal(stored.status, 'paid', '49.6 USD ≥ 0.99 × 50');
  assert.equal(stored.receivedCoin, '0');
  assert.match(stored.notes[0], /TRC20_USDT was sent instead of BTC/);
});

test('hosted payment: wallets, link, valuation at the paid coin and fees', async () => {
  const { api, bot } = setup({}, { branding: { theme: '#7c3aed' } });
  const payment = await bot.createHostedPayment({ amount: '20', currency: 'EUR', addFees: true, networks: ['btc', 'evm', 'ltc'] });
  const body = JSON.parse(api.last('/crypto/multi-hosted-wallet.php').body);
  assert.deepEqual(Object.keys(body), ['btc', 'evm', 'fiat_amount', 'fiat_currency', 'callback']);
  assert.equal(body.fiat_amount, 20);
  assert.equal(body.fiat_currency, 'EUR');
  assert.equal(payment.url, 'https://checkout.example8585859.com/crypto/hosted.php?payment_token=tok%2B%3D&add_fees=1&theme=%237c3aed&domain=checkout.example8585859.com');

  // 0.0004 BTC × 45000 = 18 EUR; required 0.99 × 20 + 0.90 fee = 20.7
  await pay(api, bot, payment, { value_coin: '0.0004', coin: 'btc', txid_in: 'h1' });
  assert.equal((await bot.getPayment(payment.id)).status, 'underpaid');
  await pay(api, bot, payment, { value_coin: '0.00006', coin: 'btc', txid_in: 'h2' });
  const stored = await bot.getPayment(payment.id);
  assert.equal(stored.receivedFiat, '20.7');
  assert.equal(stored.status, 'paid');
  await assert.rejects(bot.createHostedPayment({ amount: '5', networks: ['xmr'] }), /at least one network wallet/);
  await assert.rejects(bot.createHostedPayment({ amount: '5', networks: ['eth'] }), /Unknown network/);
});

test('a price that cannot be fetched is answered 502 and nothing is credited', async () => {
  let down = true;
  const routes = { '/crypto/btc/info.php': () => (down ? { status: 503, body: 'down' } : { coin: 'Bitcoin', prices: { USD: '50000' } }) };
  const { api, bot, events } = setup(routes);
  const payment = await bot.createHostedPayment({ amount: '50' });
  assert.deepEqual(await pay(api, bot, payment, { value_coin: '0.001', coin: 'btc', txid_in: 'd1' }), { status: 502, body: 'could not value the payment, try again' });
  assert.equal((await bot.getPayment(payment.id)).transactions.length, 0);
  assert.equal(events.length, 0);
  down = false;
  assert.equal((await pay(api, bot, payment, { value_coin: '0.001', coin: 'btc', txid_in: 'd1' })).status, 200);
  assert.equal((await bot.getPayment(payment.id)).status, 'paid');
});

test('concurrent repeats of one callback credit it once', async () => {
  const { api, bot, events } = setup();
  const payment = await bot.createHostedPayment({ amount: '50' });
  const request = callbackRequest(registeredCallback(api, payment), { value_coin: '0.0005', coin: 'btc', txid_in: 'same' });
  const results = await Promise.all(Array.from({ length: 10 }, () => bot.handleCallback(structuredClone(request))));
  assert.ok(results.every((r) => r.status === 200));
  assert.equal((await bot.getPayment(payment.id)).transactions.length, 1);
  assert.equal(events.filter((e) => e.name === 'transaction').length, 1);
});

test('a failing listener is logged and does not fail the callback', async () => {
  const { api, bot } = setup();
  quietLogger.errors.length = 0;
  bot.on('paid', () => { throw new Error('telegram is down'); });
  let after = false;
  bot.on('paid', () => { after = true; });
  const payment = await bot.createCardPayment({ amount: '10', email: 'a@example8585859.com' });
  assert.equal((await pay(api, bot, payment, { value_coin: '10', coin: 'polygon_usdc', txid_in: 'l1' })).status, 200);
  assert.equal(after, true);
  assert.match(String(quietLogger.errors[0]), /"paid" listener failed/);
});

test('listeners get a copy: changing it does not change the stored payment', async () => {
  const { api, bot } = setup();
  bot.on('paid', (payment) => { payment.status = 'pending'; payment.metadata.hacked = true; });
  const payment = await bot.createCardPayment({ amount: '10', email: 'a@example8585859.com' });
  await pay(api, bot, payment, { value_coin: '10', coin: 'polygon_usdc', txid_in: 'c1' });
  const stored = await bot.getPayment(payment.id);
  assert.equal(stored.status, 'paid');
  assert.equal(stored.metadata.hacked, undefined);
});

test('JsonFileStore keeps payments across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paygate-store-'));
  const file = join(dir, 'sub', 'payments.json');
  const { api, bot } = setup({}, { store: new JsonFileStore(file) });
  const payment = await bot.createCardPayment({ amount: '10', email: 'a@example8585859.com', metadata: { chatId: 1 } });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const restarted = new PayGateBot({ apiDomain: 'api.example8585859.com', callbackUrl: CALLBACK, secret: SECRET, wallets: WALLETS, paygate: testClient(api), store: new JsonFileStore(file) });
  assert.equal((await pay(api, restarted, payment, { value_coin: '10', coin: 'polygon_usdc', txid_in: 's1' })).status, 200);
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))[payment.id].status, 'paid');
});

test('handler() and listen(): a real HTTP request', async () => {
  const { api, bot } = setup();
  const payment = await bot.createCardPayment({ amount: '10', email: 'a@example8585859.com' });
  const server = await bot.listen(0, '127.0.0.1');
  try {
    const { port } = server.address();
    const request = callbackRequest(registeredCallback(api, payment), { value_coin: '10', coin: 'polygon_usdc', txid_in: 'h1' });
    const ok = await fetch(`http://127.0.0.1:${port}${request.url}`, { headers: request.headers });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'ok');
    assert.equal((await fetch(`http://127.0.0.1:${port}/other`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}${request.url}`)).status, 403, 'no signature header');
  } finally {
    server.close();
  }
  assert.equal((await bot.getPayment(payment.id)).status, 'paid');
});

test('handler() hands other paths to next() (Express)', async () => {
  const { bot } = setup();
  let nextCalled = false;
  bot.handler()({ url: '/health', method: 'GET', headers: {} }, {}, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
});
