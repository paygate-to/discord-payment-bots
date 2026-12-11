/** How the customer pays. */
export type PaymentMethod = 'card' | 'hosted' | 'coin';

/**
 * pending: created, nothing received yet. confirming: a crypto transaction was seen but is not
 * confirmed. underpaid: confirmed payments arrived but they are not enough yet. paid: done.
 */
export type PaymentStatus = 'pending' | 'confirming' | 'underpaid' | 'paid';

/** One confirmed transaction credited to a payment. */
export interface PaymentTransaction {
  txid: string;
  coin: string;
  /** Amount received, in `coin`. */
  value: string;
  /** Its value in the payment's currency when it arrived (crypto), or in USD (card). */
  valueFiat: string;
  at: number;
}

/** A payment created by the bot. Everything in it is JSON, so any store can keep it. */
export interface Payment {
  id: string;
  method: PaymentMethod;
  status: PaymentStatus;
  /** Price, as a plain decimal string, in `currency`. */
  amount: string;
  /** Three-letter currency code, e.g. "USD". */
  currency: string;
  /** Payment link (card and hosted payments). */
  url?: string;
  /** Card: provider the link opens directly, when one was chosen. */
  provider?: string;
  /** Card: the price in USD when the payment was created (card payouts arrive in USDC). */
  expectedUsd?: string;
  /** Hosted: the customer also pays the network fee. */
  addFees?: boolean;
  /** Coin payments: coin id ("btc", "trc20_usdt"), deposit address and amount to send. */
  coin?: string;
  coinLabel?: string;
  address?: string;
  amountCoin?: string;
  /** "bitcoin:bc1…?amount=…" for wallet apps. */
  paymentUri?: string;
  /** Coin payments: the QR code (PNG, base64). PayGateBot.qrPng() returns it as bytes. */
  qrPngBase64?: string;
  /** Time the coin amount was quoted (ms). The quoted amount is honoured for rateLockMinutes. */
  quotedAt?: number;
  /** Total received: USD for card payments, the payment's currency for crypto. */
  receivedFiat: string;
  /** Coin payments: total received in the quoted coin. */
  receivedCoin: string;
  transactions: PaymentTransaction[];
  /** Your own data: chat id, user id, product… */
  metadata: Record<string, unknown>;
  /** For occasional status checks (paygate.card.paymentStatus / paygate.crypto.paymentStatus). */
  ipnToken?: string;
  createdAt: number;
  updatedAt: number;
  paidAt?: number;
  /** Remarks about the payment, e.g. a different coin was sent. */
  notes: string[];
}

/** What a callback brought, passed to event listeners with the updated payment. */
export interface PaymentEvent {
  txid: string;
  coin: string;
  value: string;
  valueFiat?: string;
  /** All parameters of the callback (already verified). */
  params: Record<string, string>;
}
