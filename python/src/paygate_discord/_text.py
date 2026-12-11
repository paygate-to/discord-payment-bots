"""Short descriptions shared by the Telegram and Discord messages."""

from __future__ import annotations

from dataclasses import dataclass

from ._types import Payment


@dataclass(frozen=True)
class PaymentTexts:
    #: "Pay 9.99 USD by card"
    title: str
    #: One line under the title.
    subtitle: str
    #: Text of the pay button.
    button: str


def texts(payment: Payment) -> PaymentTexts:
    price = f"{payment.amount} {payment.currency}"
    if payment.method == "card":
        return PaymentTexts(f"Pay {price} by card", "Visa, Mastercard, Apple Pay, Google Pay and more.", f"💳 Pay {price}")
    if payment.method == "hosted":
        return PaymentTexts(f"Pay {price} in crypto", "Choose your coin on the payment page.", f"🪙 Pay {price}")
    label = payment.coin_label or str(payment.coin).upper()
    return PaymentTexts(f"Pay {price} in {label}", "Send exactly this amount to this address. The payment is confirmed automatically.", "")


def ticker(payment: Payment) -> str:
    """ "BTC", "USDT" from "btc", "trc20_usdt"."""
    coin = str(payment.coin or "")
    return coin.split("_", 1)[-1].upper()


def status_line(payment: Payment) -> str:
    """One line for a status message: "✅ Paid", "🕓 Waiting for payment"…"""
    if payment.status == "paid":
        return "✅ Paid"
    if payment.status == "confirming":
        return "⏳ Payment seen, waiting for confirmations"
    if payment.status == "underpaid":
        expected = f"{payment.expected_usd} USD" if payment.method == "card" else f"{payment.amount} {payment.currency}"
        return f"⚠️ Part of the payment arrived ({payment.received_fiat} of {expected})"
    return "🕓 Waiting for payment"
