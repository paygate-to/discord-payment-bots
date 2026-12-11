"""Payments, the signed callback and the events. Shared by paygate-telegram and paygate-discord."""

from __future__ import annotations

import asyncio
import copy
import logging
import re
import secrets
import time
from decimal import Context, Decimal, InvalidOperation
from typing import Any, Awaitable, Callable, Dict, Iterable, List, Mapping, Optional, Tuple, Union
from urllib.parse import urlsplit

from paygate_to import (
    HOSTED_NETWORKS,
    AsyncPayGate,
    CallbackData,
    CallbackToken,
    Coin,
    InvalidArgumentError,
    PayGateError,
    coin_id,
    header_from,
    raw_query_from,
)

from ._store import MemoryStore, PaymentStore
from ._types import Payment, PaymentEvent, PaymentTransaction

log = logging.getLogger("paygate")

PaymentListener = Callable[[Payment, PaymentEvent], Union[Awaitable[Any], Any]]
EVENTS = ("paid", "underpaid", "pending", "transaction")

_NATIVE = {"btc": "btc", "bch": "bitcoincash", "ltc": "ltc", "doge": "doge", "zec": "zec", "xmr": "xmr", "eth": "evm", "trx": "trc20", "xrp": "xrp"}
_CHAIN = {"sol": "solana", "ton": "ton", "trc20": "trc20"}
_STABLECOIN = re.compile(r"_(usdc|usdt|usdc\.e|usdt0)$")
_AMOUNT = re.compile(r"^\d+(\.\d+)?$")
_VALUE = re.compile(r"^\d+(\.\d+)?([eE][+-]?\d+)?$")
_COIN_CACHE_SECONDS = 3600
_MATH = Context(prec=60)


def network_of(coin: str) -> str:
    """The network wallet a coin is paid out to: EVM chains share the evm wallet."""
    ident = coin_id(coin)
    chain, sep, _ = ident.partition("_")
    if not sep:
        return _NATIVE.get(ident, ident)
    return _CHAIN.get(chain, "evm")


def _dec(value: Union[str, int, float, Decimal]) -> Decimal:
    return _MATH.create_decimal(str(value))


def _text(value: Decimal) -> str:
    """A Decimal as a plain string without trailing zeros ("20.7", "0.001")."""
    text = format(value.normalize(_MATH), "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def _add(a: str, b: str) -> str:
    return _text(_MATH.add(_dec(a), _dec(b)))


def _mul(a: str, b: Union[str, float]) -> str:
    return _text(_MATH.multiply(_dec(a), _dec(b)))


def _gte(a: str, b: str) -> bool:
    return _dec(a) >= _dec(b)


class PayGateBot:
    """Card and crypto payments for a bot: creates payments, verifies PayGate.to's signed callback,
    judges the amount received and tells your code when a payment is paid.

        pay = PayGateBot(
            api_domain="api-yourshop-….paygate.to",
            checkout_domain="checkout.yourshop.com",
            callback_url="https://bot.example.com/paygate/callback",
            secret=os.environ["PAYGATE_CALLBACK_SECRET"],
            wallets={"card": "0x…", "btc": "bc1q…", "evm": "0x…"},
        )
    """

    def __init__(
        self,
        api_domain: Optional[str] = None,
        checkout_domain: Optional[str] = None,
        *,
        callback_url: str,
        secret: str,
        wallets: Mapping[str, Any],
        store: Optional[PaymentStore] = None,
        card_tolerance: float = 0.6,
        crypto_tolerance: float = 0.99,
        rate_lock_minutes: float = 180,
        branding: Optional[Mapping[str, str]] = None,
        paygate: Optional[AsyncPayGate] = None,
    ) -> None:
        """
        api_domain: your dedicated API endpoint (api-….paygate.to) or your own API domain.
        checkout_domain: your own checkout domain, required for card and hosted payments.
        callback_url: public URL of the callback endpoint PayGate.to calls when a payment arrives,
            e.g. https://bot.example.com/paygate/callback. Serve it with start_server() or handle_callback().
        secret: at least 32 random characters, kept secret: ties each callback to its payment.
        wallets: your payout wallets: "card" (USDC on Polygon), "evm", "btc", "bitcoincash", "ltc", "doge",
            "solana", "trc20", "xmr", "zec", "ton", "xrp", and "coins" ({"erc20_usdt": "0x…"}) for one coin.
        store: where payments are kept (default: in memory). Use JsonFileStore or your database in production.
        card_tolerance: share of the USD price that must arrive for card payments (default 0.60: card
            payouts arrive in USDC after the provider's fee).
        crypto_tolerance: share of the price that must arrive for crypto payments (default 0.99).
        rate_lock_minutes: minutes the coin amount quoted for a coin payment is honoured even if the price moves.
        branding: white-label colours and logo of the hosted pages.
        paygate: your own AsyncPayGate client (custom transport, timeouts, callback keys).
        """
        if paygate is None:
            if not api_domain:
                raise InvalidArgumentError("api_domain is required: your dedicated API endpoint (api-….paygate.to) or your own API domain.")
            paygate = AsyncPayGate(api_domain, checkout_domain)
        self.paygate = paygate
        self._tokens = CallbackToken(secret)
        parts = urlsplit(str(callback_url or ""))
        if parts.scheme not in ("http", "https") or not parts.netloc or parts.query or parts.fragment:
            raise InvalidArgumentError(
                "callback_url must be the public http(s) URL of your callback endpoint, without a query string, "
                "e.g. https://bot.example.com/paygate/callback."
            )
        self.callback_url = str(callback_url)
        self.callback_path = parts.path or "/"
        self._wallets: Dict[str, Any] = dict(wallets or {})
        unknown = set(self._wallets) - set(HOSTED_NETWORKS) - {"card", "coins"}
        if unknown:
            raise InvalidArgumentError(f"Unknown wallet(s): {', '.join(sorted(unknown))}. Use card, coins, {', '.join(HOSTED_NETWORKS)}.")
        self.store: PaymentStore = store if store is not None else MemoryStore()
        self.card_tolerance = _share(card_tolerance, "card_tolerance")
        self.crypto_tolerance = _share(crypto_tolerance, "crypto_tolerance")
        if isinstance(rate_lock_minutes, bool) or not isinstance(rate_lock_minutes, (int, float)) or rate_lock_minutes < 0:
            raise InvalidArgumentError("rate_lock_minutes must be 0 or more.")
        self.rate_lock_seconds = float(rate_lock_minutes) * 60
        self.branding = dict(branding) if branding else None
        self._listeners: Dict[str, List[PaymentListener]] = {name: [] for name in EVENTS}
        self._locks: Dict[str, Tuple[asyncio.Lock, int]] = {}
        self._coin_cache: Optional[Tuple[float, Dict[str, Coin]]] = None

    # Events -------------------------------------------------------------------------------------

    def on(self, event: str, listener: Optional[PaymentListener] = None) -> Any:
        """Listen for "paid", "underpaid", "pending" or "transaction". Use it directly or as a decorator:

            @pay.on("paid")
            async def deliver(payment, event): ...

        Listeners may be async; their errors are logged, never raised.
        """
        if event not in EVENTS:
            raise InvalidArgumentError(f'Unknown event "{event}". Use paid, underpaid, pending or transaction.')
        if listener is None:
            def decorator(fn: PaymentListener) -> PaymentListener:
                self._listeners[event].append(fn)
                return fn

            return decorator
        self._listeners[event].append(listener)
        return listener

    def off(self, event: str, listener: PaymentListener) -> None:
        self._listeners[event] = [fn for fn in self._listeners.get(event, []) if fn is not listener]

    # Payments -----------------------------------------------------------------------------------

    async def get_payment(self, payment_id: str) -> Optional[Payment]:
        """A payment by id."""
        return await self.store.get(payment_id) if payment_id else None

    async def create_card_payment(
        self,
        amount: Union[str, int, float, Decimal],
        email: str,
        currency: str = "USD",
        provider: Optional[str] = None,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> Payment:
        """Card payment (Visa, Mastercard, Apple Pay, Google Pay…), paid out to wallets["card"] in USDC.

        email: the customer's email (card providers require it). provider: open one provider directly
        ("stripe"…) instead of the list of providers.
        """
        wallet = self._wallets.get("card")
        if not wallet:
            raise InvalidArgumentError('Card payments need wallets["card"]: your USDC wallet on Polygon (0x…).')
        price, code = _price(amount, currency)
        payment_id = _new_id()
        expected = await self.paygate.card.convert_to_usd(price, code)
        created = await self.paygate.card.create_wallet(wallet, self._callback_for(payment_id))
        url = self.paygate.card.payment_url(created, price, email, code, provider=provider, branding=None if provider else self.branding)
        payment = Payment(
            id=payment_id, method="card", amount=price, currency=code, url=url, provider=provider,
            expected_usd=expected.value, ipn_token=created.ipn_token, metadata=dict(metadata or {}),
        )
        await self.store.set(payment)
        return payment

    async def create_hosted_payment(
        self,
        amount: Union[str, int, float, Decimal],
        currency: str = "USD",
        add_fees: bool = False,
        networks: Optional[Iterable[str]] = None,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> Payment:
        """Hosted multi-coin page: the customer picks the coin. networks: those offered (default: every
        network you have a wallet for). add_fees: the customer also pays the network fee."""
        price, code = _price(amount, currency)
        wallets: Dict[str, str] = {}
        for network in networks if networks is not None else HOSTED_NETWORKS:
            if network not in HOSTED_NETWORKS:
                raise InvalidArgumentError(f'Unknown network "{network}". Use: {", ".join(HOSTED_NETWORKS)}.')
            if self._wallets.get(network):
                wallets[network] = self._wallets[network]
        if not wallets:
            raise InvalidArgumentError(f"Hosted payments need at least one network wallet in wallets: {', '.join(HOSTED_NETWORKS)}.")
        payment_id = _new_id()
        hosted = await self.paygate.crypto.create_hosted_wallet(wallets, price, code, self._callback_for(payment_id))
        url = self.paygate.crypto.hosted_payment_url(hosted, add_fees=add_fees, branding=self.branding)
        payment = Payment(
            id=payment_id, method="hosted", amount=price, currency=code, url=url, add_fees=bool(add_fees),
            ipn_token=hosted.ipn_token, metadata=dict(metadata or {}),
        )
        await self.store.set(payment)
        return payment

    async def create_coin_payment(
        self,
        coin: str,
        amount: Union[str, int, float, Decimal],
        currency: str = "USD",
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> Payment:
        """Crypto payment in the chat: a deposit address, the exact amount and a QR code.
        coin: "btc", "trc20_usdt", "erc20/usdc"… (see paygate.crypto.coins())."""
        ident = coin_id(coin or "")
        payout = self._wallet_for(ident)
        price, code = _price(amount, currency)
        info = (await self.coins()).get(ident)
        if info is None:
            raise InvalidArgumentError(f'"{ident}" is not a supported coin. See paygate.crypto.coins().')
        quote = await self.paygate.crypto.convert(ident, price, code)
        if info.minimum and not _gte(quote.value, info.minimum):
            raise InvalidArgumentError(f"{price} {code} is {quote.value} {info.ticker.upper()}, below the minimum of {info.minimum}.")
        payment_id = _new_id()
        wallet = await self.paygate.crypto.create_wallet(ident, payout, self._callback_for(payment_id))
        qr = await self.paygate.crypto.qr_code(ident, wallet.address_in, quote.value)
        payment = Payment(
            id=payment_id, method="coin", amount=price, currency=code, coin=ident, coin_label=info.label,
            address=wallet.address_in, amount_coin=quote.value, payment_uri=qr.payment_uri, qr_png_base64=qr.png_base64,
            quoted_at=time.time(), ipn_token=wallet.ipn_token, metadata=dict(metadata or {}),
        )
        await self.store.set(payment)
        return payment

    async def coins(self) -> Dict[str, Coin]:
        """Every supported coin (cached for an hour)."""
        if self._coin_cache is None or time.monotonic() - self._coin_cache[0] > _COIN_CACHE_SECONDS:
            self._coin_cache = (time.monotonic(), await self.paygate.crypto.coins())
        return self._coin_cache[1]

    async def available_coins(self) -> Dict[str, Coin]:
        """Coins you can take in the chat with your wallets, keyed by id."""
        return {ident: coin for ident, coin in (await self.coins()).items() if self._has_wallet_for(ident)}

    # Callback -----------------------------------------------------------------------------------

    async def handle_callback(self, url: str, headers: Any) -> Tuple[int, str]:
        """Processes a callback request (any framework): url is the path with the raw query string,
        headers any mapping. Returns (HTTP status, body)."""
        raw_query = raw_query_from({"url": url})
        result = await self.paygate.callbacks.verify(
            self.callback_url,
            raw_query,
            header_from({"headers": headers}, "X-PayGate-Signature"),
            header_from({"headers": headers}, "X-PayGate-Key-Id"),
        )
        if not result.valid:
            return 403, f"invalid signature ({result.reason})"
        data = CallbackData.from_query_string(raw_query)
        payment_id = data.get("payment") or ""
        if not self._tokens.verify(payment_id, data.get(self._tokens.param)):
            return 403, "invalid payment token"
        lock = self._acquire(payment_id)
        try:
            async with lock:
                return await self._process(payment_id, data)
        finally:
            self._release(payment_id)

    async def aiohttp_handler(self, request: Any) -> Any:
        """aiohttp request handler: app.router.add_get(pay.callback_path, pay.aiohttp_handler)."""
        from aiohttp import web

        status, body = await self.handle_callback(request.raw_path, request.headers)
        return web.Response(status=status, text=body)

    async def start_server(self, port: int = 8080, host: str = "0.0.0.0") -> Any:
        """Starts an aiohttp server for the callback endpoint (put HTTPS in front of it: a reverse
        proxy or a tunnel). Returns the aiohttp AppRunner; await runner.cleanup() to stop it."""
        from aiohttp import web

        app = web.Application()
        app.router.add_route("GET", self.callback_path, self.aiohttp_handler)
        app.router.add_route("POST", self.callback_path, self.aiohttp_handler)
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        site = web.TCPSite(runner, host, port)
        await site.start()
        return runner

    async def _process(self, payment_id: str, data: CallbackData) -> Tuple[int, str]:
        payment = await self.store.get(payment_id)
        if payment is None:
            return 404, "unknown payment"
        txid = data.txid_in or ""
        coin = coin_id(data.coin or "")
        value = data.value_coin or ""
        if not txid or not coin or not _VALUE.match(value):
            return 400, "incomplete callback"
        event = PaymentEvent(txid=txid, coin=coin, value=value, params=data.all())

        if data.pending:
            if payment.status == "pending":
                payment.status = "confirming"
                payment.updated_at = time.time()
                await self.store.set(payment)
                await self._emit("pending", payment, event)
            return 200, "ok"
        if any(t.txid == txid for t in payment.transactions):
            return 200, "ok"  # callbacks repeat until answered: credit each transaction once

        # Value the transaction before changing anything: a failure is answered with 502 and PayGate.to calls again.
        value_fiat = "0"
        note = None
        try:
            if payment.method == "card":
                if _STABLECOIN.search(coin):
                    value_fiat = _text(_dec(value))
                else:
                    note = f"{value} {coin} was sent to the card deposit address; it is not counted."
                required = _mul(payment.expected_usd or payment.amount, self.card_tolerance)
            else:
                value_fiat = _mul(value, await self.paygate.crypto.price(coin, payment.currency))
                required = _mul(payment.amount, self.crypto_tolerance)
                if payment.add_fees:
                    fee = (await self.paygate.crypto.fees(coin)).fiat.get(payment.currency)
                    if fee is None:
                        raise PayGateError(f"No {payment.currency} fee estimate for {coin}.")
                    required = _add(required, fee)
        except PayGateError:
            return 502, "could not value the payment, try again"

        now = time.time()
        if note:
            payment.notes.append(note)
        payment.transactions.append(PaymentTransaction(txid=txid, coin=coin, value=value, value_fiat=value_fiat, at=now))
        payment.received_fiat = _add(payment.received_fiat, value_fiat)
        event.value_fiat = value_fiat
        locked = False
        if payment.method == "coin":
            if coin == payment.coin:
                payment.received_coin = _add(payment.received_coin, value)
                # Rate lock: the exact coin amount quoted to the customer is honoured for rate_lock_minutes.
                locked = now - (payment.quoted_at or 0) <= self.rate_lock_seconds and _gte(
                    payment.received_coin, _mul(payment.amount_coin or "0", self.crypto_tolerance)
                )
            else:
                payment.notes.append(f"{value} {coin.upper()} was sent instead of {str(payment.coin).upper()}; it is counted at its value.")
        paid = locked or _gte(payment.received_fiat, required)
        was_paid = payment.status == "paid"
        if not was_paid:
            payment.status = "paid" if paid else "underpaid"
            if paid:
                payment.paid_at = now
        payment.updated_at = now
        await self.store.set(payment)

        await self._emit("transaction", payment, event)
        if not was_paid:
            await self._emit("paid" if paid else "underpaid", payment, event)
        return 200, "ok"

    async def _emit(self, name: str, payment: Payment, event: PaymentEvent) -> None:
        for listener in list(self._listeners[name]):
            try:
                result = listener(copy.deepcopy(payment), event)
                if asyncio.iscoroutine(result) or isinstance(result, asyncio.Future):
                    await result
            except Exception:  # noqa: BLE001 - a failing listener must not fail the callback
                log.exception('PayGate "%s" listener failed', name)

    def _acquire(self, payment_id: str) -> asyncio.Lock:
        lock, users = self._locks.get(payment_id, (asyncio.Lock(), 0))
        self._locks[payment_id] = (lock, users + 1)
        return lock

    def _release(self, payment_id: str) -> None:
        lock, users = self._locks[payment_id]
        if users <= 1:
            del self._locks[payment_id]
        else:
            self._locks[payment_id] = (lock, users - 1)

    def _callback_for(self, payment_id: str) -> str:
        return self._tokens.callback_url(self.callback_url, {"payment": payment_id})

    def _has_wallet_for(self, coin: str) -> bool:
        return bool((self._wallets.get("coins") or {}).get(coin) or self._wallets.get(network_of(coin)))

    def _wallet_for(self, coin: str) -> str:
        wallet = (self._wallets.get("coins") or {}).get(coin) or self._wallets.get(network_of(coin))
        if not wallet:
            raise InvalidArgumentError(f'No payout wallet for {coin}: set wallets["{network_of(coin)}"] (or wallets["coins"]["{coin}"]).')
        return str(wallet)


def _new_id() -> str:
    return secrets.token_hex(8)


def _share(value: float, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 < value <= 1:
        raise InvalidArgumentError(f"{label} must be a share between 0 and 1, e.g. 0.99.")
    return float(value)


def _price(amount: Union[str, int, float, Decimal], currency: str) -> Tuple[str, str]:
    code = str(currency or "USD").strip().upper()
    if not re.match(r"^[A-Z]{3}$", code):
        raise InvalidArgumentError(f'Currency "{code}" must be a three-letter code such as USD.')
    if isinstance(amount, bool):
        raise InvalidArgumentError("Amount must be a number such as 9.99.")
    if isinstance(amount, float):
        text = repr(amount)
    elif isinstance(amount, Decimal):
        text = format(amount, "f")
    else:
        text = str(amount).strip()
    try:
        positive = _AMOUNT.match(text) is not None and Decimal(text) > 0
    except InvalidOperation:
        positive = False
    if not positive:
        raise InvalidArgumentError(f'Amount "{text}" must be a positive number such as 9.99.')
    return text, code
