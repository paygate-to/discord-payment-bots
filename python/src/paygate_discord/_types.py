"""The payment record kept by the store, and the event passed to listeners."""

from __future__ import annotations

import base64
import time
from dataclasses import asdict, dataclass, field, fields
from typing import Any, Dict, List, Optional


@dataclass
class PaymentTransaction:
    """One confirmed transaction credited to a payment."""

    txid: str
    coin: str
    #: Amount received, in `coin`.
    value: str
    #: Its value in the payment's currency when it arrived (crypto), or in USD (card).
    value_fiat: str
    at: float


@dataclass
class Payment:
    """A payment created by the bot. Everything in it is JSON, so any store can keep it.

    status: "pending" (nothing received yet), "confirming" (a crypto transaction was seen but is not
    confirmed), "underpaid" (confirmed payments arrived but they are not enough yet) or "paid".
    """

    id: str
    #: "card", "hosted" or "coin".
    method: str
    #: Price, as a plain decimal string, in `currency`.
    amount: str
    currency: str
    status: str = "pending"
    #: Payment link (card and hosted payments).
    url: Optional[str] = None
    #: Card: provider the link opens directly, when one was chosen.
    provider: Optional[str] = None
    #: Card: the price in USD when the payment was created (card payouts arrive in USDC).
    expected_usd: Optional[str] = None
    #: Hosted: the customer also pays the network fee.
    add_fees: bool = False
    #: Coin payments: coin id ("btc", "trc20_usdt"), its name, deposit address and amount to send.
    coin: Optional[str] = None
    coin_label: Optional[str] = None
    address: Optional[str] = None
    amount_coin: Optional[str] = None
    #: "bitcoin:bc1…?amount=…" for wallet apps.
    payment_uri: Optional[str] = None
    #: Coin payments: the QR code (PNG, base64). See qr_png.
    qr_png_base64: Optional[str] = None
    #: Time the coin amount was quoted (seconds). The quoted amount is honoured for rate_lock_minutes.
    quoted_at: Optional[float] = None
    #: Total received: USD for card payments, the payment's currency for crypto.
    received_fiat: str = "0"
    #: Coin payments: total received in the quoted coin.
    received_coin: str = "0"
    transactions: List[PaymentTransaction] = field(default_factory=list)
    #: Your own data: chat id, user id, product…
    metadata: Dict[str, Any] = field(default_factory=dict)
    #: For occasional status checks (paygate.card.payment_status / paygate.crypto.payment_status).
    ipn_token: Optional[str] = None
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    paid_at: Optional[float] = None
    #: Remarks about the payment, e.g. a different coin was sent.
    notes: List[str] = field(default_factory=list)

    @property
    def paid(self) -> bool:
        return self.status == "paid"

    @property
    def qr_png(self) -> Optional[bytes]:
        """The QR code of a coin payment as PNG bytes."""
        return base64.b64decode(self.qr_png_base64) if self.qr_png_base64 else None

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "Payment":
        known = {f.name for f in fields(cls)}
        values = {k: v for k, v in data.items() if k in known}
        values["transactions"] = [PaymentTransaction(**t) for t in values.get("transactions", [])]
        return cls(**values)


@dataclass
class PaymentEvent:
    """What a callback brought, passed to listeners with the updated payment."""

    txid: str
    coin: str
    value: str
    #: All parameters of the callback (already verified).
    params: Dict[str, str]
    value_fiat: Optional[str] = None
