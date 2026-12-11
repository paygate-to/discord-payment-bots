"""Core behaviour shared by paygate-telegram and paygate-discord."""

import asyncio
import json
import os
import stat

import pytest

from .conftest import CALLBACK, SECRET, FakeApi, callback_request, make_client

from paygate_discord import InvalidArgumentError, JsonFileStore, PayGateBot, network_of  # noqa: E402

WALLETS = {"card": "0xCardUsdc", "btc": "bc1qmine", "evm": "0xEvmMine", "trc20": "TMine"}


def run(coro):
    return asyncio.run(coro)


def setup(routes=None, **options):
    api = FakeApi(routes)
    bot = PayGateBot(callback_url=CALLBACK, secret=SECRET, wallets=options.pop("wallets", WALLETS), paygate=make_client(api), **options)
    events = []
    for name in ("paid", "underpaid", "pending", "transaction"):
        bot.on(name, lambda payment, event, name=name: events.append((name, payment.status, event.txid, event.value_fiat)))
    return api, bot, events


async def pay(api, bot, payment, params, **kwargs):
    url, headers = callback_request(api.registered_callback(payment), params, **kwargs)
    return await bot.handle_callback(url, headers)


def test_options_are_validated():
    base = dict(api_domain="api.example8585859.com", callback_url=CALLBACK, secret=SECRET, wallets=WALLETS)
    for change in [dict(callback_url="https://bot.example/cb?x=1"), dict(callback_url="not a url"), dict(secret="short"),
                   dict(card_tolerance=1.5), dict(crypto_tolerance=0), dict(api_domain="api.paygate.to"), dict(wallets={"eth": "0x"}),
                   dict(rate_lock_minutes=-1)]:
        with pytest.raises(InvalidArgumentError):
            PayGateBot(**{**base, **change})
    with pytest.raises(InvalidArgumentError, match="Unknown event"):
        PayGateBot(**base).on("done", lambda p, e: None)


def test_coins_map_to_their_network_wallet():
    assert [network_of(c) for c in ["btc", "bch", "eth", "erc20/usdt", "arbitrum_usdc.e", "sol_usdc", "trc20_usdt", "trx", "ton_usdt", "xrp"]] == [
        "btc", "bitcoincash", "evm", "evm", "evm", "solana", "trc20", "trc20", "ton", "xrp"]


def test_card_payment_wallet_link_and_stored_payment():
    api, bot, _ = setup()
    payment = run(bot.create_card_payment("9.99", "buyer@example8585859.com", currency="eur", metadata={"chat_id": 42}))
    assert (payment.method, payment.status, payment.currency, payment.expected_usd) == ("card", "pending", "EUR", "10.99")
    assert len(payment.id) == 16
    assert payment.url == ("https://checkout.example8585859.com/pay.php?address=enc%2BAddr%3D%3D&amount=9.99"
                           "&email=buyer%40example8585859.com&currency=EUR&domain=checkout.example8585859.com")
    callback = api.registered_callback(payment)
    assert callback.startswith(CALLBACK + f"?payment={payment.id}&token=")
    assert run(bot.get_payment(payment.id)).metadata == {"chat_id": 42}


def test_card_payment_with_a_provider_and_input_checks():
    _, bot, _ = setup()
    payment = run(bot.create_card_payment(25, "a@example8585859.com", provider="stripe"))
    assert payment.url.startswith("https://checkout.example8585859.com/process-payment.php?address=enc%2BAddr%3D%3D&amount=25&provider=stripe&")
    for amount, currency, email in [("0", "USD", "a@b.co"), ("1e3", "USD", "a@b.co"), ("5", "dollars", "a@b.co"), ("5", "USD", ""), (True, "USD", "a@b.co")]:
        with pytest.raises(InvalidArgumentError):
            run(bot.create_card_payment(amount, email, currency=currency))
    _, no_card, _ = setup(wallets={"btc": "bc1q"})
    with pytest.raises(InvalidArgumentError, match=r'wallets\["card"\]'):
        run(no_card.create_card_payment("5", "a@b.co"))


def test_card_callback_paid_once_at_60_percent_repeats_ignored():
    api, bot, events = setup()

    async def scenario():
        payment = await bot.create_card_payment("100", "a@example8585859.com")
        assert await pay(api, bot, payment, {"value_coin": "61.5", "coin": "polygon_usdc", "txid_in": "0xT1"}) == (200, "ok")
        stored = await bot.get_payment(payment.id)
        assert (stored.status, stored.received_fiat) == ("paid", "61.5")
        assert stored.paid_at
        assert await pay(api, bot, payment, {"value_coin": "61.5", "coin": "polygon_usdc", "txid_in": "0xT1"}) == (200, "ok")
        await pay(api, bot, payment, {"value_coin": "5", "coin": "polygon_usdc", "txid_in": "0xT2"})
        assert (await bot.get_payment(payment.id)).received_fiat == "66.5"

    run(scenario())
    assert [e[0] for e in events] == ["transaction", "paid", "transaction"]


def test_card_underpaid_then_paid_other_coins_not_counted():
    api, bot, events = setup()

    async def scenario():
        payment = await bot.create_card_payment("100", "a@example8585859.com")
        await pay(api, bot, payment, {"value_coin": "30", "coin": "polygon_usdc", "txid_in": "a"})
        assert (await bot.get_payment(payment.id)).status == "underpaid"
        await pay(api, bot, payment, {"value_coin": "1", "coin": "btc", "txid_in": "b"})
        after = await bot.get_payment(payment.id)
        assert after.received_fiat == "30" and "not counted" in after.notes[0]
        await pay(api, bot, payment, {"value_coin": "30.00", "coin": "polygon_usdt", "txid_in": "c"})
        assert (await bot.get_payment(payment.id)).status == "paid"

    run(scenario())
    assert [e[0] for e in events if e[0] != "transaction"] == ["underpaid", "underpaid", "paid"]


def test_forged_tampered_and_foreign_callbacks_are_refused():
    api, bot, events = setup()

    async def scenario():
        payment = await bot.create_card_payment("10", "a@example8585859.com")
        registered = api.registered_callback(payment)
        params = {"value_coin": "1000", "coin": "polygon_usdc", "txid_in": "x"}
        url, headers = callback_request(registered, params, signature="AAAA")
        assert (await bot.handle_callback(url, headers))[0] == 403
        url, headers = callback_request(registered, params)
        assert (await bot.handle_callback(url.replace("value_coin=1000", "value_coin=100000"), headers))[0] == 403
        assert "signature_absent" in (await bot.handle_callback(url, {}))[1]
        foreign = f"{CALLBACK}?payment={payment.id}&token={'0' * 64}"
        assert await bot.handle_callback(*callback_request(foreign, params)) == (403, "invalid payment token")
        assert (await bot.get_payment(payment.id)).status == "pending"

    run(scenario())
    assert events == []


def test_unknown_payment_and_incomplete_callbacks():
    api, bot, _ = setup()
    _, other, _ = setup()

    async def scenario():
        payment = await bot.create_card_payment("10", "a@example8585859.com")
        url, headers = callback_request(api.registered_callback(payment), {"value_coin": "10", "coin": "polygon_usdc", "txid_in": "t"})
        assert await other.handle_callback(url, headers) == (404, "unknown payment")
        assert (await pay(api, bot, payment, {"coin": "polygon_usdc", "txid_in": "t"}))[0] == 400
        assert (await pay(api, bot, payment, {"value_coin": "1,5", "coin": "polygon_usdc", "txid_in": "t"}))[0] == 400

    run(scenario())


def test_pending_notice():
    api, bot, events = setup()

    async def scenario():
        payment = await bot.create_coin_payment("btc", "50")
        await pay(api, bot, payment, {"value_coin": "0.001", "coin": "btc", "txid_in": "p1", "pending": "1"})
        await pay(api, bot, payment, {"value_coin": "0.001", "coin": "btc", "txid_in": "p1", "pending": "1"})
        stored = await bot.get_payment(payment.id)
        assert (stored.status, len(stored.transactions)) == ("confirming", 0)
        await pay(api, bot, payment, {"value_coin": "0.001", "coin": "btc", "txid_in": "p1"})
        assert (await bot.get_payment(payment.id)).status == "paid"

    run(scenario())
    assert [e[0] for e in events] == ["pending", "transaction", "paid"]


def test_coin_payment_quote_address_qr_and_minimum():
    api, bot, _ = setup()
    payment = run(bot.create_coin_payment("BTC", "50", metadata={"user_id": 7}))
    assert (payment.method, payment.coin, payment.coin_label, payment.address, payment.amount_coin) == ("coin", "btc", "Bitcoin", "bc1qdeposit", "0.00100000")
    assert payment.payment_uri == "bitcoin:bc1qdeposit?amount=0.00100000"
    assert payment.qr_png == b"\x89PNG\r\n\x1a\n"
    assert "address=bc1qmine" in api.last("/crypto/btc/wallet.php")["url"]
    with pytest.raises(InvalidArgumentError, match=r"below the minimum of 0\.00008"):
        run(bot.create_coin_payment("btc", "1"))
    with pytest.raises(InvalidArgumentError, match=r'wallets\["ltc"\]'):
        run(bot.create_coin_payment("ltc", "10"))
    assert sorted(run(bot.available_coins())) == ["btc", "polygon_usdc", "trc20_usdt"]


def test_rate_lock_honours_the_quoted_amount():
    price = {"USD": "50000"}
    api, bot, events = setup({"/crypto/btc/info.php": lambda url, body: {"coin": "Bitcoin", "prices": price}})

    async def scenario():
        payment = await bot.create_coin_payment("btc", "50")
        price["USD"] = "40000"
        await pay(api, bot, payment, {"value_coin": "0.001", "coin": "btc", "txid_in": "r1"})
        stored = await bot.get_payment(payment.id)
        assert (stored.status, stored.received_coin, stored.received_fiat) == ("paid", "0.001", "40")

    run(scenario())
    assert [e for e in events if e[0] == "paid"][0][3] == "40"


def test_after_the_rate_lock_the_current_price_counts():
    price = {"USD": "50000"}
    api, bot, _ = setup({"/crypto/btc/info.php": lambda url, body: {"coin": "Bitcoin", "prices": price}}, rate_lock_minutes=0)

    async def scenario():
        payment = await bot.create_coin_payment("btc", "50")
        await asyncio.sleep(0.01)
        price["USD"] = "40000"
        await pay(api, bot, payment, {"value_coin": "0.001", "coin": "btc", "txid_in": "r1"})
        assert (await bot.get_payment(payment.id)).status == "underpaid"
        price["USD"] = "60000"
        await pay(api, bot, payment, {"value_coin": "0.0002", "coin": "btc", "txid_in": "r2"})
        stored = await bot.get_payment(payment.id)
        assert (stored.received_fiat, stored.status) == ("52", "paid")

    run(scenario())


def test_another_coin_is_counted_at_its_value():
    api, bot, _ = setup()

    async def scenario():
        payment = await bot.create_coin_payment("btc", "50")
        await pay(api, bot, payment, {"value_coin": "49.6", "coin": "trc20_usdt", "txid_in": "u1"})
        stored = await bot.get_payment(payment.id)
        assert (stored.status, stored.received_coin) == ("paid", "0")
        assert "TRC20_USDT was sent instead of BTC" in stored.notes[0]

    run(scenario())


def test_hosted_payment_valuation_and_fees():
    api, bot, _ = setup(branding={"theme": "#7c3aed"})

    async def scenario():
        payment = await bot.create_hosted_payment("20", currency="EUR", add_fees=True, networks=["btc", "evm", "ltc"])
        body = json.loads(api.last("/crypto/multi-hosted-wallet.php")["body"])
        assert list(body) == ["btc", "evm", "fiat_amount", "fiat_currency", "callback"]
        assert (body["fiat_amount"], body["fiat_currency"]) == (20, "EUR")
        assert payment.url == "https://checkout.example8585859.com/crypto/hosted.php?payment_token=tok%2B%3D&add_fees=1&theme=%237c3aed&domain=checkout.example8585859.com"
        await pay(api, bot, payment, {"value_coin": "0.0004", "coin": "btc", "txid_in": "h1"})
        assert (await bot.get_payment(payment.id)).status == "underpaid"
        await pay(api, bot, payment, {"value_coin": "0.00006", "coin": "btc", "txid_in": "h2"})
        stored = await bot.get_payment(payment.id)
        assert (stored.received_fiat, stored.status) == ("20.7", "paid")
        with pytest.raises(InvalidArgumentError, match="at least one network wallet"):
            await bot.create_hosted_payment("5", networks=["xmr"])
        with pytest.raises(InvalidArgumentError, match="Unknown network"):
            await bot.create_hosted_payment("5", networks=["eth"])

    run(scenario())


def test_a_price_that_cannot_be_fetched_is_answered_502():
    state = {"down": True}
    routes = {"/crypto/btc/info.php": lambda url, body: (503, "down") if state["down"] else {"coin": "Bitcoin", "prices": {"USD": "50000"}}}
    api, bot, events = setup(routes)

    async def scenario():
        payment = await bot.create_hosted_payment("50")
        assert await pay(api, bot, payment, {"value_coin": "0.001", "coin": "btc", "txid_in": "d1"}) == (502, "could not value the payment, try again")
        assert (await bot.get_payment(payment.id)).transactions == []
        state["down"] = False
        assert (await pay(api, bot, payment, {"value_coin": "0.001", "coin": "btc", "txid_in": "d1"}))[0] == 200
        assert (await bot.get_payment(payment.id)).status == "paid"

    run(scenario())
    assert [e[0] for e in events] == ["transaction", "paid"]


def test_concurrent_repeats_credit_once():
    api, bot, events = setup()

    async def scenario():
        payment = await bot.create_hosted_payment("50")
        url, headers = callback_request(api.registered_callback(payment), {"value_coin": "0.0005", "coin": "btc", "txid_in": "same"})
        results = await asyncio.gather(*[bot.handle_callback(url, headers) for _ in range(10)])
        assert all(r[0] == 200 for r in results)
        assert len((await bot.get_payment(payment.id)).transactions) == 1
        assert bot._locks == {}

    run(scenario())
    assert len([e for e in events if e[0] == "transaction"]) == 1


def test_a_failing_listener_is_logged_not_raised(caplog):
    api, bot, _ = setup()
    after = []

    @bot.on("paid")
    async def broken(payment, event):
        raise RuntimeError("telegram is down")

    bot.on("paid", lambda payment, event: after.append(payment.id))

    async def scenario():
        payment = await bot.create_card_payment("10", "a@example8585859.com")
        assert (await pay(api, bot, payment, {"value_coin": "10", "coin": "polygon_usdc", "txid_in": "l1"}))[0] == 200

    run(scenario())
    assert len(after) == 1
    assert 'PayGate "paid" listener failed' in caplog.text


def test_listeners_get_a_copy():
    api, bot, _ = setup()

    @bot.on("paid")
    def change(payment, event):
        payment.status = "pending"
        payment.metadata["hacked"] = True

    async def scenario():
        payment = await bot.create_card_payment("10", "a@example8585859.com")
        await pay(api, bot, payment, {"value_coin": "10", "coin": "polygon_usdc", "txid_in": "c1"})
        stored = await bot.get_payment(payment.id)
        assert stored.status == "paid" and "hacked" not in stored.metadata

    run(scenario())


def test_json_file_store_keeps_payments_across_restarts(tmp_path):
    path = tmp_path / "sub" / "payments.json"
    api, bot, _ = setup(store=JsonFileStore(str(path)))

    async def scenario():
        payment = await bot.create_coin_payment("btc", "50", metadata={"chat_id": 1})
        assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
        restarted = PayGateBot(callback_url=CALLBACK, secret=SECRET, wallets=WALLETS, paygate=make_client(api), store=JsonFileStore(str(path)))
        assert (await pay(api, restarted, payment, {"value_coin": "0.001", "coin": "btc", "txid_in": "s1"}))[0] == 200
        saved = json.loads(path.read_text())[payment.id]
        assert saved["status"] == "paid" and saved["transactions"][0]["txid"] == "s1"
        reloaded = await JsonFileStore(str(path)).get(payment.id)
        assert reloaded.qr_png == b"\x89PNG\r\n\x1a\n" and reloaded.metadata == {"chat_id": 1}

    run(scenario())


def test_start_server_real_http_request():
    import urllib.error
    import urllib.request

    api, bot, _ = setup()

    async def scenario():
        payment = await bot.create_card_payment("10", "a@example8585859.com")
        runner = await bot.start_server(0, "127.0.0.1")
        try:
            port = runner.addresses[0][1]
            url, headers = callback_request(api.registered_callback(payment), {"value_coin": "10", "coin": "polygon_usdc", "txid_in": "h1"})

            def get(path, hdrs=None):
                request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers=hdrs or {})
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                try:
                    with opener.open(request) as response:
                        return response.status, response.read().decode()
                except urllib.error.HTTPError as error:
                    return error.code, error.read().decode()

            assert await asyncio.to_thread(get, url, headers) == (200, "ok")
            assert (await asyncio.to_thread(get, "/other"))[0] == 404
            assert (await asyncio.to_thread(get, url))[0] == 403
        finally:
            await runner.cleanup()
        assert (await bot.get_payment(payment.id)).status == "paid"

    run(scenario())
