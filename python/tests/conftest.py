"""Test helpers: a fake PayGate API (routes by path) and a key pair that signs callbacks like PayGate.to."""

import base64
import json
from urllib.parse import parse_qs, urlencode, urlsplit

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from paygate_to import AsyncPayGate

API = "api-test8585859-0123456789abcdef01234567.paygate.to"
CHECKOUT = "checkout.example8585859.com"
CALLBACK = "https://bot.example8585859.com/paygate/callback"
SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef"

_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
PEM = _KEY.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode()


def _q(url, name):
    return parse_qs(urlsplit(url).query).get(name, [None])[0]


def default_routes():
    return {
        "/control/convert.php": lambda url, body: {"status": "success", "value_coin": f"{float(_q(url, 'value')) * 1.1:.2f}", "exchange_rate": "1.1"},
        "/control/wallet.php": lambda url, body: {"address_in": "enc%2BAddr%3D%3D", "polygon_address_in": "0xPolygonIn", "callback_url": _q(url, "callback"), "ipn_token": "ipn%3D"},
        "/crypto/info.php": lambda url, body: {
            "btc": {"coin": "Bitcoin", "ticker": "btc", "minimum_transaction_coin": "0.00008", "logo": ""},
            "ltc": {"coin": "Litecoin", "ticker": "ltc", "minimum_transaction_coin": "0.002", "logo": ""},
            "trc20": {"usdt": {"coin": "Tether", "ticker": "usdt", "minimum_transaction_coin": "5", "logo": ""}},
            "polygon": {"usdc": {"coin": "USD Coin", "ticker": "usdc", "minimum_transaction_coin": "1", "logo": ""}},
        },
        "/crypto/btc/convert.php": lambda url, body: {"value_coin": f"{float(_q(url, 'value')) / 50000:.8f}", "exchange_rate": "0.00002"},
        "/crypto/btc/wallet.php": lambda url, body: {"address_in": "bc1qdeposit", "callback_url": _q(url, "callback"), "ipn_token": "ipnbtc"},
        "/crypto/btc/qrcode.php": lambda url, body: {"qr_code": "iVBORw0KGgo=", "payment_uri": f"bitcoin:{_q(url, 'address')}?amount={_q(url, 'amount')}"},
        "/crypto/btc/info.php": lambda url, body: {"coin": "Bitcoin", "minimum": "0.00008", "prices": {"USD": "50000", "EUR": "45000"}},
        "/crypto/ltc/info.php": lambda url, body: {"coin": "Litecoin", "prices": {"USD": "100", "EUR": "90"}},
        "/crypto/trc20/usdt/info.php": lambda url, body: {"coin": "Tether", "prices": {"USD": "1", "EUR": "0.9"}},
        "/crypto/btc/fees.php": lambda url, body: {"status": "success", "estimated_cost": "0.00002", "estimated_cost_currency": {"USD": "1.00", "EUR": "0.90"}},
        "/crypto/multi-hosted-wallet.php": lambda url, body: {"payment_token": "tok%2B%3D", "callback_url": json.loads(body)["callback"], "ipn_token": "ipnhosted"},
    }


class FakeApi:
    """A paygate_to transport answering by path."""

    def __init__(self, routes=None):
        self.routes = {**default_routes(), **(routes or {})}
        self.requests = []

    def __call__(self, method, url, headers, body, timeout):
        self.requests.append({"method": method, "url": url, "body": body})
        path = urlsplit(url).path
        if path not in self.routes:
            raise AssertionError(f"No fake route for {path}")
        out = self.routes[path](url, body)
        if isinstance(out, tuple):
            return out
        return 200, json.dumps(out)

    def last(self, path):
        for request in reversed(self.requests):
            if urlsplit(request["url"]).path == path:
                return request
        return None

    def registered_callback(self, payment):
        for request in reversed(self.requests):
            callback = _q(request["url"], "callback") or (json.loads(request["body"])["callback"] if request["body"] else None)
            if callback and f"payment={payment.id}" in callback:
                return callback
        raise AssertionError("callback not found")


def make_client(api):
    return AsyncPayGate(API, CHECKOUT, transport=api, retries=0, callback_keys={"v1": PEM})


def callback_request(registered, params, signature=None, key_id="v1"):
    """(url, headers) of a signed callback, as PayGate.to sends it."""
    base, _, own = registered.partition("?")
    query = own + "&" + urlencode(params)
    sig = signature or base64.b64encode(_KEY.sign(f"{base}?{query}".encode(), padding.PKCS1v15(), hashes.SHA256())).decode()
    return f"{urlsplit(base).path}?{query}", {"X-PayGate-Signature": sig, "X-PayGate-Key-Id": key_id}


@pytest.fixture
def api():
    return FakeApi()
