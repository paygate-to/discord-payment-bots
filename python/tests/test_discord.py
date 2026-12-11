"""Discord messages: shapes, and discord.py's channel.send() against a local Discord REST API."""

import asyncio
import json

import discord
import pytest
from aiohttp import web

from paygate_discord import EMBED_COLOR, QR_FILE, PayGateDiscord, discord_payload, discord_status_payload

from .conftest import CALLBACK, SECRET, FakeApi, make_client

USER = {"id": "1", "username": "shop", "discriminator": "0", "avatar": None, "global_name": None, "bot": True}


def reply(data):
    # discord.py reads a body as JSON only for the exact type "application/json", as Discord sends it.
    return web.Response(body=json.dumps(data).encode(), headers={"Content-Type": "application/json"})


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def pay():
    return PayGateDiscord(callback_url=CALLBACK, secret=SECRET, wallets={"card": "0xCard", "btc": "bc1qmine", "evm": "0xEvm"}, paygate=make_client(FakeApi()))


def test_card_payload(pay):
    payment = run(pay.create_card_payment("9.99", "a@example8585859.com"))
    payload = discord_payload(payment)
    assert payload["embeds"] == [{"title": "Pay 9.99 USD by card", "description": "Visa, Mastercard, Apple Pay, Google Pay and more.",
                                  "color": EMBED_COLOR, "footer": {"text": f"Payment {payment.id}"}}]
    assert payload["components"] == [{"type": 1, "components": [{"type": 2, "style": 5, "label": "💳 Pay 9.99 USD", "url": payment.url}]}]
    assert discord_payload(payment, button="Buy")["components"][0]["components"][0]["label"] == "Buy"


def test_coin_payload(pay):
    payment = run(pay.create_coin_payment("btc", "50"))
    embed = discord_payload(payment)["embeds"][0]
    assert embed["title"] == "Pay 50 USD in Bitcoin"
    assert [f["value"] for f in embed["fields"]] == ["```\n0.00100000 BTC\n```", "```\nbc1qdeposit\n```"]
    assert embed["image"] == {"url": f"attachment://{QR_FILE}"}


def test_status_payload(pay):
    payment = run(pay.create_hosted_payment("5"))
    assert discord_status_payload(payment)["description"] == "🕓 Waiting for payment"
    payment.status = "paid"
    assert discord_status_payload(payment)["color"] == 0x16A34A


def test_discord_py_objects(pay):
    async def scenario():
        card = await pay.create_card_payment("9.99", "a@example8585859.com")
        coin = await pay.create_coin_payment("btc", "50")
        card_kwargs = pay.message(card)
        coin_kwargs = pay.message(coin)
        assert isinstance(card_kwargs["embed"], discord.Embed) and card_kwargs["embed"].title == "Pay 9.99 USD by card"
        button = card_kwargs["view"].children[0]
        assert (button.style, button.url, button.label) == (discord.ButtonStyle.link, card.url, "💳 Pay 9.99 USD")
        assert "file" not in card_kwargs
        assert set(coin_kwargs) == {"embed", "file"}
        assert coin_kwargs["file"].filename == QR_FILE
        assert pay.status(coin)["embed"].description == "🕓 Waiting for payment"

    run(scenario())


def test_discord_py_sends_the_messages(pay, monkeypatch):
    requests = []

    async def handle(request):
        if request.method == "GET" and request.path.endswith("/applications/@me"):
            return reply({"id": "1", "name": "Shop", "icon": None, "description": "", "bot_public": True, "bot_require_code_grant": False, "verify_key": "0", "flags": 0, "owner": USER, "summary": "", "rpc_origins": []})
        if request.method == "GET":
            return reply(USER)
        if request.content_type == "application/json":
            body = {"json": await request.json()}
        else:
            body = {}
            async for part in await request.multipart():
                if part.filename:
                    body["file"] = (part.filename, await part.read())
                else:
                    body[part.name] = json.loads(await part.text())
        requests.append((request.path, body))
        return reply({
            "id": str(len(requests)), "channel_id": "42", "type": 0, "content": "", "author": USER, "timestamp": "2026-12-11T00:00:00+00:00",
            "edited_timestamp": None, "tts": False, "mention_everyone": False, "mentions": [], "mention_roles": [], "attachments": [],
            "embeds": [], "pinned": False, "flags": 0, "components": [],
        })

    async def scenario():
        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", handle)
        runner = web.AppRunner(app)
        await runner.setup()
        await web.TCPSite(runner, "127.0.0.1", 0).start()
        monkeypatch.setattr(discord.http.Route, "BASE", f"http://127.0.0.1:{runner.addresses[0][1]}/api/v10")
        card = await pay.create_card_payment("9.99", "a@example8585859.com")
        coin = await pay.create_coin_payment("btc", "50")
        client = discord.Client(intents=discord.Intents.none())
        try:
            await client.login("test-token")
            channel = client.get_partial_messageable(42)
            await channel.send(**pay.message(card))
            await channel.send(**pay.message(coin))
        finally:
            await client.close()
            await runner.cleanup()
        return card

    card = run(scenario())
    assert [r[0] for r in requests] == ["/api/v10/channels/42/messages", "/api/v10/channels/42/messages"]
    text = requests[0][1]["json"]
    assert text["embeds"][0]["title"] == "Pay 9.99 USD by card"
    button = text["components"][0]["components"][0]
    assert {k: button[k] for k in ("type", "style", "label", "url")} == {"type": 2, "style": 5, "label": "💳 Pay 9.99 USD", "url": card.url}
    coin = requests[1][1]
    assert coin["file"][0] == QR_FILE and coin["file"][1].startswith(b"\x89PNG")
    assert coin["payload_json"]["embeds"][0]["image"]["url"] == f"attachment://{QR_FILE}"
