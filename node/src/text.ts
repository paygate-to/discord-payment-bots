import type { Payment } from './types.js';

/** Short descriptions shared by the Telegram and Discord messages. */
export interface PaymentTexts {
  /** "Pay 9.99 USD by card" */
  title: string;
  /** One line under the title. */
  subtitle: string;
  /** Text of the pay button. */
  button: string;
}

export function texts(payment: Payment): PaymentTexts {
  const price = `${payment.amount} ${payment.currency}`;
  if (payment.method === 'card') {
    return { title: `Pay ${price} by card`, subtitle: 'Visa, Mastercard, Apple Pay, Google Pay and more.', button: `💳 Pay ${price}` };
  }
  if (payment.method === 'hosted') {
    return { title: `Pay ${price} in crypto`, subtitle: 'Choose your coin on the payment page.', button: `🪙 Pay ${price}` };
  }
  return {
    title: `Pay ${price} in ${payment.coinLabel ?? String(payment.coin).toUpperCase()}`,
    subtitle: 'Send exactly this amount to this address. The payment is confirmed automatically.',
    button: '',
  };
}

/** "BTC", "USDT" from "btc", "trc20_usdt". */
export function ticker(payment: Payment): string {
  const coin = String(payment.coin ?? '');
  return coin.slice(coin.indexOf('_') + 1).toUpperCase();
}

/** One line for a status message: "Paid", "Waiting for payment"… */
export function statusLine(payment: Payment): string {
  switch (payment.status) {
    case 'paid':
      return '✅ Paid';
    case 'confirming':
      return '⏳ Payment seen, waiting for confirmations';
    case 'underpaid':
      return `⚠️ Part of the payment arrived (${payment.receivedFiat} of ${payment.method === 'card' ? `${payment.expectedUsd} USD` : `${payment.amount} ${payment.currency}`})`;
    default:
      return '🕓 Waiting for payment';
  }
}
