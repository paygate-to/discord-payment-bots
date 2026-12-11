"""Where payments are kept between the moment they are created and the callback that pays them."""

from __future__ import annotations

import copy
import json
import os
import tempfile
import threading
from typing import Dict, Optional

from ._types import Payment

try:
    from typing import Protocol
except ImportError:  # pragma: no cover - Python < 3.8
    Protocol = object  # type: ignore[assignment]


class PaymentStore(Protocol):
    """Implement it on your database (Redis, Postgres, Mongo…) for production."""

    async def get(self, payment_id: str) -> Optional[Payment]: ...

    async def set(self, payment: Payment) -> None: ...


class MemoryStore:
    """Keeps payments in memory: they are lost when the bot restarts. Good for trying things out."""

    def __init__(self) -> None:
        self._payments: Dict[str, Payment] = {}

    async def get(self, payment_id: str) -> Optional[Payment]:
        payment = self._payments.get(payment_id)
        return copy.deepcopy(payment) if payment is not None else None

    async def set(self, payment: Payment) -> None:
        self._payments[payment.id] = copy.deepcopy(payment)


class JsonFileStore:
    """Keeps payments in one JSON file, rewritten atomically on every change. Fine for a small bot on
    one server; use a database when several processes share the payments."""

    def __init__(self, path: str) -> None:
        self.path = os.fspath(path)
        self._payments: Optional[Dict[str, dict]] = None
        self._lock = threading.Lock()

    async def get(self, payment_id: str) -> Optional[Payment]:
        with self._lock:
            data = self._load().get(payment_id)
        return Payment.from_dict(copy.deepcopy(data)) if data is not None else None

    async def set(self, payment: Payment) -> None:
        with self._lock:
            payments = self._load()
            payments[payment.id] = payment.to_dict()
            directory = os.path.dirname(os.path.abspath(self.path))
            os.makedirs(directory, exist_ok=True)
            fd, temp = tempfile.mkstemp(dir=directory, prefix=".payments-", suffix=".tmp")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    json.dump(payments, handle, indent=2)
                    handle.write("\n")
                os.chmod(temp, 0o600)
                os.replace(temp, self.path)
            except BaseException:
                if os.path.exists(temp):
                    os.unlink(temp)
                raise

    def _load(self) -> Dict[str, dict]:
        if self._payments is None:
            try:
                with open(self.path, encoding="utf-8") as handle:
                    self._payments = json.load(handle)
            except FileNotFoundError:
                self._payments = {}
        return self._payments
