// Shared by paygate-telegram and paygate-discord: payments, the signed callback and the events.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  CallbackData,
  CallbackToken,
  InvalidArgumentError,
  PayGate,
  PayGateError,
  coinId,
  rawQueryFrom,
  type Branding,
  type Coin,
  type HostedNetwork,
} from 'paygate-to';
import { add, gte, mul } from './decimal.js';
import { MemoryStore, type PaymentStore } from './store.js';
import type { Payment, PaymentEvent, PaymentMethod, PaymentStatus } from './types.js';

/** Your payout wallets. Payments are forwarded to them as soon as they are confirmed. */
export interface Wallets {
  /** USDC wallet on Polygon (0x…) for card payments. */
  card?: string;
  /** EVM wallet (0x…): ETH and tokens on ERC20, BEP20, Polygon, Arbitrum, Base, Optimism, Avalanche… */
  evm?: string;
  btc?: string;
  bitcoincash?: string;
  ltc?: string;
  doge?: string;
  solana?: string;
  /** TRON wallet (T…): TRX and TRC20 tokens. */
  trc20?: string;
  xmr?: string;
  zec?: string;
  ton?: string;
  /** XRP Ledger: "r…", "r…?dt=TAG" or an X-address. */
  xrp?: string;
  /** Wallet for one coin, when it is not the network's wallet: { erc20_usdt: '0x…' }. */
  coins?: Record<string, string>;
}

export interface PayGateBotOptions {
  /** Required: your dedicated API endpoint (api-….paygate.to) or your own API domain. */
  apiDomain: string;
  /** Your own checkout domain, required for card and hosted payments. */
  checkoutDomain?: string;
  /**
   * Public URL of the callback endpoint that PayGate.to calls when a payment arrives, e.g.
   * https://bot.example.com/paygate/callback. Serve it with listen() or handler().
   */
  callbackUrl: string;
  /** At least 32 random characters, kept secret: ties each callback to its payment. */
  secret: string;
  wallets: Wallets;
  /** Where payments are kept (default: in memory). Use JsonFileStore or your database in production. */
  store?: PaymentStore;
  /**
   * Share of the price that must arrive. card (default 0.60): card payouts arrive in USDC after the
   * provider's fee. crypto (default 0.99).
   */
  tolerance?: { card?: number; crypto?: number };
  /** Minutes the coin amount quoted for a coin payment is honoured even if the price moves (default 180). */
  rateLockMinutes?: number;
  /** White-label colours and logo of the hosted pages. */
  branding?: Branding;
  /** Your own PayGate client (custom fetch, timeouts, callback keys). Built from apiDomain/checkoutDomain when absent. */
  paygate?: PayGate;
  /** Where listener errors are reported (default: console). */
  logger?: { error(...args: unknown[]): void };
}

export interface CardPaymentOptions {
  amount: string | number;
  /** Default USD. */
  currency?: string;
  /** The customer's email: card providers require it. */
  email: string;
  /** Open one provider directly ("stripe"…) instead of the list of providers. See paygate.card.providers(). */
  provider?: string;
  metadata?: Record<string, unknown>;
}

export interface HostedPaymentOptions {
  amount: string | number;
  currency?: string;
  /** The customer also pays the network fee. */
  addFees?: boolean;
  /** Networks offered (default: every network you have a wallet for). */
  networks?: HostedNetwork[];
  metadata?: Record<string, unknown>;
}

export interface CoinPaymentOptions {
  /** "btc", "trc20_usdt", "erc20/usdc"… (see paygate.crypto.coins()). */
  coin: string;
  amount: string | number;
  currency?: string;
  metadata?: Record<string, unknown>;
}

/** The request parts handleCallback() needs: the URL as received (path and raw query) and the headers. */
export interface CallbackRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface CallbackResponse {
  status: number;
  body: string;
}

export type PaymentListener = (payment: Payment, event: PaymentEvent) => unknown;
export type PaymentEventName = 'paid' | 'underpaid' | 'pending' | 'transaction';

const NETWORKS: readonly HostedNetwork[] = ['evm', 'btc', 'bitcoincash', 'ltc', 'doge', 'solana', 'trc20', 'xmr', 'zec', 'ton', 'xrp'];
const NATIVE: Record<string, HostedNetwork> = {
  btc: 'btc', bch: 'bitcoincash', ltc: 'ltc', doge: 'doge', zec: 'zec', xmr: 'xmr', eth: 'evm', trx: 'trc20', xrp: 'xrp',
};
const CHAIN: Record<string, HostedNetwork> = { sol: 'solana', ton: 'ton', trc20: 'trc20' };
const STABLECOIN = /_(usdc|usdt|usdc\.e|usdt0)$/;
const COIN_CACHE_MS = 60 * 60 * 1000;

/** The network wallet a coin is paid out to: EVM chains share the evm wallet. */
export function networkOf(coin: string): HostedNetwork {
  const id = coinId(coin);
  const sep = id.indexOf('_');
  if (sep === -1) {
    return NATIVE[id] ?? (id as HostedNetwork);
  }
  return CHAIN[id.slice(0, sep)] ?? 'evm';
}

/**
 * Card and crypto payments for a bot: creates payments, verifies PayGate.to's signed callback,
 * judges the amount received and tells your code when a payment is paid.
 */
export class PayGateBot {
  readonly paygate: PayGate;
  readonly store: PaymentStore;
  readonly callbackUrl: string;
  readonly callbackPath: string;
  private readonly tokens: CallbackToken;
  private readonly wallets: Wallets;
  private readonly tolerance: { card: number; crypto: number };
  private readonly rateLockMs: number;
  private readonly branding?: Branding;
  private readonly logger: { error(...args: unknown[]): void };
  private readonly listeners = new Map<PaymentEventName, PaymentListener[]>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private coinCache?: { at: number; coins: Promise<Record<string, Coin>> };

  constructor(options: PayGateBotOptions) {
    if (!options || typeof options !== 'object') {
      throw new InvalidArgumentError('Pass the options: apiDomain, callbackUrl, secret and wallets.');
    }
    this.paygate = options.paygate ?? new PayGate({ apiDomain: options.apiDomain, ...(options.checkoutDomain ? { checkoutDomain: options.checkoutDomain } : {}) });
    this.tokens = new CallbackToken(options.secret);
    let parsed: URL;
    try {
      parsed = new URL(String(options.callbackUrl ?? ''));
    } catch {
      throw new InvalidArgumentError('callbackUrl must be the public https URL of your callback endpoint, e.g. https://bot.example.com/paygate/callback.');
    }
    if (!/^https?:$/.test(parsed.protocol) || parsed.search !== '' || parsed.hash !== '') {
      throw new InvalidArgumentError('callbackUrl must be an http(s) URL without a query string, e.g. https://bot.example.com/paygate/callback.');
    }
    this.callbackUrl = parsed.href;
    this.callbackPath = parsed.pathname;
    this.wallets = { ...(options.wallets ?? {}) };
    this.store = options.store ?? new MemoryStore();
    this.tolerance = {
      card: share(options.tolerance?.card ?? 0.6, 'tolerance.card'),
      crypto: share(options.tolerance?.crypto ?? 0.99, 'tolerance.crypto'),
    };
    const minutes = options.rateLockMinutes ?? 180;
    if (!(minutes >= 0) || !Number.isFinite(minutes)) {
      throw new InvalidArgumentError('rateLockMinutes must be 0 or more.');
    }
    this.rateLockMs = minutes * 60 * 1000;
    if (options.branding) this.branding = options.branding;
    this.logger = options.logger ?? console;
  }

  /** Listen for payment events. Listeners may be async; their errors are logged, never thrown. */
  on(event: PaymentEventName, listener: PaymentListener): this {
    if (!['paid', 'underpaid', 'pending', 'transaction'].includes(event)) {
      throw new InvalidArgumentError(`Unknown event "${event}". Use paid, underpaid, pending or transaction.`);
    }
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  off(event: PaymentEventName, listener: PaymentListener): this {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((l) => l !== listener));
    return this;
  }

  /** A payment by id. */
  async getPayment(id: string): Promise<Payment | undefined> {
    return id ? this.store.get(id) : undefined;
  }

  /** Card payment (Visa, Mastercard, Apple Pay, Google Pay…), paid out to wallets.card in USDC. */
  async createCardPayment(options: CardPaymentOptions): Promise<Payment> {
    const wallet = this.wallets.card;
    if (!wallet) {
      throw new InvalidArgumentError('Card payments need wallets.card: your USDC wallet on Polygon (0x…).');
    }
    const { amount, currency } = this.price(options);
    const id = newId();
    const expected = await this.paygate.card.convertToUsd(amount, currency);
    const created = await this.paygate.card.createWallet(wallet, this.callbackFor(id));
    const urlOptions = options.provider ? { provider: options.provider } : this.branding ? { branding: this.branding } : {};
    const url = this.paygate.card.paymentUrl(created, amount, options.email, currency, urlOptions);
    return this.save(this.newPayment(id, 'card', amount, currency, options.metadata, {
      url,
      ...(options.provider ? { provider: options.provider } : {}),
      expectedUsd: expected.value,
      ipnToken: created.ipnToken,
    }));
  }

  /** Hosted multi-coin page: the customer picks the coin. */
  async createHostedPayment(options: HostedPaymentOptions): Promise<Payment> {
    const { amount, currency } = this.price(options);
    const wanted = options.networks ?? NETWORKS;
    const wallets: Partial<Record<HostedNetwork, string>> = {};
    for (const network of wanted) {
      if (!NETWORKS.includes(network)) {
        throw new InvalidArgumentError(`Unknown network "${network}". Use: ${NETWORKS.join(', ')}.`);
      }
      const address = this.wallets[network];
      if (address) wallets[network] = address;
    }
    if (Object.keys(wallets).length === 0) {
      throw new InvalidArgumentError(`Hosted payments need at least one network wallet in wallets: ${NETWORKS.join(', ')}.`);
    }
    const id = newId();
    const hosted = await this.paygate.crypto.createHostedWallet(wallets, amount, currency, this.callbackFor(id));
    const addFees = options.addFees === true;
    const url = this.paygate.crypto.hostedPaymentUrl(hosted, { addFees, ...(this.branding ? { branding: this.branding } : {}) });
    return this.save(this.newPayment(id, 'hosted', amount, currency, options.metadata, { url, addFees, ipnToken: hosted.ipnToken }));
  }

  /** Crypto payment in the chat: a deposit address, the exact amount and a QR code. */
  async createCoinPayment(options: CoinPaymentOptions): Promise<Payment> {
    const coin = coinId(options.coin ?? '');
    const payout = this.walletFor(coin);
    const { amount, currency } = this.price(options);
    const info = (await this.coins())[coin];
    if (!info) {
      throw new InvalidArgumentError(`"${coin}" is not a supported coin. See paygate.crypto.coins().`);
    }
    const quote = await this.paygate.crypto.convert(coin, amount, currency);
    if (info.minimum !== '' && !gte(quote.value, info.minimum)) {
      throw new InvalidArgumentError(`${amount} ${currency} is ${quote.value} ${info.ticker.toUpperCase()}, below the minimum of ${info.minimum}.`);
    }
    const id = newId();
    const wallet = await this.paygate.crypto.createWallet(coin, payout, this.callbackFor(id));
    const qr = await this.paygate.crypto.qrCode(coin, wallet.addressIn, quote.value);
    return this.save(this.newPayment(id, 'coin', amount, currency, options.metadata, {
      coin,
      coinLabel: info.label,
      address: wallet.addressIn,
      amountCoin: quote.value,
      paymentUri: qr.paymentUri,
      qrPngBase64: qr.pngBase64,
      quotedAt: Date.now(),
      ipnToken: wallet.ipnToken,
    }));
  }

  /** The QR code of a coin payment as PNG bytes. */
  qrPng(payment: Payment): Buffer | undefined {
    return payment.qrPngBase64 ? Buffer.from(payment.qrPngBase64, 'base64') : undefined;
  }

  /** Every supported coin (cached for an hour). */
  async coins(): Promise<Record<string, Coin>> {
    if (!this.coinCache || Date.now() - this.coinCache.at > COIN_CACHE_MS) {
      const coins = this.paygate.crypto.coins();
      this.coinCache = { at: Date.now(), coins };
      coins.catch(() => {
        if (this.coinCache?.coins === coins) this.coinCache = undefined;
      });
    }
    return this.coinCache.coins;
  }

  /** Coins you can take in the chat with your wallets, keyed by id. */
  async availableCoins(): Promise<Record<string, Coin>> {
    const out: Record<string, Coin> = {};
    for (const [id, coin] of Object.entries(await this.coins())) {
      if (this.hasWalletFor(id)) out[id] = coin;
    }
    return out;
  }

  /**
   * Processes a callback request (any framework): verifies the signature and the payment token,
   * credits the transaction once, judges the amount and fires the events.
   */
  async handleCallback(request: CallbackRequest): Promise<CallbackResponse> {
    const rawQuery = rawQueryFrom({ url: request.url, headers: request.headers });
    const result = await this.paygate.callbacks.verify(
      this.callbackUrl,
      rawQuery,
      header(request.headers, 'x-paygate-signature'),
      header(request.headers, 'x-paygate-key-id'),
    );
    if (!result.valid) {
      return { status: 403, body: `invalid signature (${result.reason})` };
    }
    const data = CallbackData.fromQueryString(rawQuery);
    const id = data.get('payment') ?? '';
    if (!this.tokens.verify(id, data.get(this.tokens.param))) {
      return { status: 403, body: 'invalid payment token' };
    }
    return this.locked(id, () => this.process(id, data));
  }

  /** Request handler for node:http, Express, Fastify (raw), Koa (ctx.req/ctx.res)… Other paths get 404 (or next()). */
  handler(): (req: IncomingMessage, res: ServerResponse, next?: (error?: unknown) => void) => void {
    return (req, res, next) => {
      const url = (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? '/';
      const path = url.split('?')[0];
      if (path !== this.callbackPath || (req.method !== 'GET' && req.method !== 'POST')) {
        if (next) return next();
        res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
        return;
      }
      this.handleCallback({ url, headers: req.headers }).then(
        (out) => res.writeHead(out.status, { 'Content-Type': 'text/plain' }).end(out.body),
        (error) => {
          this.logger.error('PayGate callback failed:', error);
          res.writeHead(500, { 'Content-Type': 'text/plain' }).end('error');
        },
      );
    };
  }

  /** Starts an HTTP server for the callback endpoint (put HTTPS in front of it: a reverse proxy or a tunnel). */
  listen(port: number, host?: string): Promise<Server> {
    const server = createServer(this.handler());
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve(server);
      });
    });
  }

  private async process(id: string, data: CallbackData): Promise<CallbackResponse> {
    const payment = await this.store.get(id);
    if (!payment) {
      return { status: 404, body: 'unknown payment' };
    }
    const txid = data.txidIn ?? '';
    const coin = coinId(data.coin ?? '');
    const value = data.valueCoin ?? '';
    if (txid === '' || coin === '' || !/^\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)) {
      return { status: 400, body: 'incomplete callback' };
    }
    const event: PaymentEvent = { txid, coin, value, params: data.all() };

    if (data.pending) {
      if (payment.status === 'pending') {
        payment.status = 'confirming';
        payment.updatedAt = Date.now();
        await this.store.set(payment);
        await this.emit('pending', payment, event);
      }
      return { status: 200, body: 'ok' };
    }
    if (payment.transactions.some((t) => t.txid === txid)) {
      return { status: 200, body: 'ok' }; // callbacks repeat until answered: credit each transaction once
    }

    // Value the transaction before changing anything: a failure is answered with 502 and PayGate.to calls again.
    let valueFiat = '0';
    let required: string;
    try {
      if (payment.method === 'card') {
        if (STABLECOIN.test(coin)) {
          valueFiat = value;
        } else {
          payment.notes.push(`${value} ${coin} was sent to the card deposit address; it is not counted.`);
        }
        required = mul(payment.expectedUsd ?? payment.amount, this.tolerance.card);
      } else {
        valueFiat = mul(value, await this.paygate.crypto.price(coin, payment.currency));
        required = mul(payment.amount, this.tolerance.crypto);
        if (payment.addFees) {
          const fee = (await this.paygate.crypto.fees(coin)).fiat[payment.currency];
          if (fee === undefined) throw new PayGateError(`No ${payment.currency} fee estimate for ${coin}.`);
          required = add(required, fee);
        }
      }
    } catch (error) {
      if (!(error instanceof PayGateError)) throw error;
      return { status: 502, body: 'could not value the payment, try again' };
    }

    const now = Date.now();
    payment.transactions.push({ txid, coin, value, valueFiat, at: now });
    payment.receivedFiat = add(payment.receivedFiat, valueFiat);
    event.valueFiat = valueFiat;
    let locked = false;
    if (payment.method === 'coin') {
      if (coin === payment.coin) {
        payment.receivedCoin = add(payment.receivedCoin, value);
        // Rate lock: the exact coin amount quoted to the customer is honoured for rateLockMinutes.
        locked = now - (payment.quotedAt ?? 0) <= this.rateLockMs && gte(payment.receivedCoin, mul(payment.amountCoin ?? '0', this.tolerance.crypto));
      } else {
        payment.notes.push(`${value} ${coin.toUpperCase()} was sent instead of ${String(payment.coin).toUpperCase()}; it is counted at its value.`);
      }
    }
    const paid = locked || gte(payment.receivedFiat, required);
    const wasPaid = payment.status === 'paid';
    if (!wasPaid) {
      payment.status = paid ? 'paid' : 'underpaid';
      if (paid) payment.paidAt = now;
    }
    payment.updatedAt = now;
    await this.store.set(payment);

    await this.emit('transaction', payment, event);
    if (!wasPaid) {
      await this.emit(paid ? 'paid' : 'underpaid', payment, event);
    }
    return { status: 200, body: 'ok' };
  }

  private async emit(name: PaymentEventName, payment: Payment, event: PaymentEvent): Promise<void> {
    for (const listener of this.listeners.get(name) ?? []) {
      try {
        await listener(structuredClone(payment), event);
      } catch (error) {
        this.logger.error(`PayGate "${name}" listener failed:`, error);
      }
    }
  }

  private async locked<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => undefined);
    this.locks.set(id, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    }
  }

  private price(options: { amount: string | number; currency?: string }): { amount: string; currency: string } {
    const currency = String(options.currency ?? 'USD').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new InvalidArgumentError(`Currency "${currency}" must be a three-letter code such as USD.`);
    }
    const amount = typeof options.amount === 'number' ? String(options.amount) : String(options.amount ?? '').trim();
    if (!/^\d+(\.\d+)?$/.test(amount) || !(Number(amount) > 0)) {
      throw new InvalidArgumentError(`Amount "${amount}" must be a positive number such as 9.99.`);
    }
    return { amount, currency };
  }

  private callbackFor(id: string): string {
    return this.tokens.callbackUrl(this.callbackUrl, { payment: id });
  }

  private hasWalletFor(coin: string): boolean {
    return !!(this.wallets.coins?.[coin] ?? this.wallets[networkOf(coin)]);
  }

  private walletFor(coin: string): string {
    const wallet = this.wallets.coins?.[coin] ?? this.wallets[networkOf(coin)];
    if (!wallet) {
      throw new InvalidArgumentError(`No payout wallet for ${coin}: set wallets.${networkOf(coin)} (or wallets.coins["${coin}"]).`);
    }
    return wallet;
  }

  private newPayment(id: string, method: PaymentMethod, amount: string, currency: string, metadata: Record<string, unknown> | undefined, extra: Partial<Payment>): Payment {
    const now = Date.now();
    return {
      id,
      method,
      status: 'pending' as PaymentStatus,
      amount,
      currency,
      ...extra,
      receivedFiat: '0',
      receivedCoin: '0',
      transactions: [],
      metadata: { ...(metadata ?? {}) },
      createdAt: now,
      updatedAt: now,
      notes: [],
    };
  }

  private async save(payment: Payment): Promise<Payment> {
    await this.store.set(payment);
    return payment;
  }
}

function newId(): string {
  return randomBytes(8).toString('hex');
}

function share(value: number, label: string): number {
  if (typeof value !== 'number' || !(value > 0 && value <= 1)) {
    throw new InvalidArgumentError(`${label} must be a share between 0 and 1, e.g. 0.99.`);
  }
  return value;
}

function header(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === name) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}
