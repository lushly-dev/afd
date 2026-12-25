"""A card's buttons, delivered as Teams delivers an ``Action.Submit``."""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock, patch

from afd import error, success

from botcore_teams.bot import TeamsBot
from botcore_teams.cards import render_command_result
from botcore_teams.config import TeamsConfig


def _message(text: str | None, value: dict[str, str] | None) -> MagicMock:
    """A turn holding one ``message`` activity."""
    ctx = MagicMock()
    ctx.activity.type = "message"
    ctx.activity.text = text
    ctx.activity.value = value
    ctx.activity.channel_data = {"tenant": {"id": "tenant-123"}}
    ctx.activity.from_property.aad_object_id = "user-1"
    ctx.activity.from_property.name = "Test User"
    ctx.activity.conversation.id = "conv-1"
    ctx.send_activity = AsyncMock()
    return ctx


async def _dispatched(ctx: MagicMock) -> list[str]:
    """The commands the bot runs for ``ctx``."""
    client = MagicMock()
    client.call = AsyncMock(return_value=success({"tasks": []}))
    with patch("botcore.registry.get_client", return_value=client):
        await TeamsBot(TeamsConfig(tenant_id="tenant-123")).on_message_activity(ctx)
    return [call.args[0] for call in client.call.await_args_list]


async def test_typed_message_runs_its_command() -> None:
    assert await _dispatched(_message("list tasks", None)) == ["task_list"]


async def test_suggestion_button_runs_its_command() -> None:
    card = render_command_result(success({"ok": True}, suggestions=["list tasks"]))
    button = card["actions"][0]
    assert button["type"] == "Action.Submit"

    # Teams sends an Action.Submit as a message with the button's data in `value` and no text.
    assert await _dispatched(_message(None, button["data"])) == ["task_list"]


async def test_retry_button_reruns_the_message_each_time_it_fails() -> None:
    failed = error("BUSY", "Busy.", suggestion="Try again.", retryable=True)
    card = render_command_result(failed, original_text="list tasks")
    client = MagicMock()
    client.call = AsyncMock(return_value=failed)
    bot = TeamsBot(TeamsConfig(tenant_id="tenant-123"))

    # The second press is on the card that answers the first.
    for press in (1, 2):
        ctx = _message(None, card["actions"][0]["data"])
        with patch("botcore.registry.get_client", return_value=client):
            await bot.on_message_activity(ctx)
        assert [call.args[0] for call in client.call.await_args_list] == ["task_list"] * press
        card = ctx.send_activity.await_args.args[0].attachments[0].content


async def test_button_from_another_tenant_runs_nothing() -> None:
    ctx = _message(None, {"action": "followup", "text": "list tasks"})
    ctx.activity.channel_data = {"tenant": {"id": "other-tenant"}}

    assert await _dispatched(ctx) == []
    card = ctx.send_activity.await_args.args[0].attachments[0].content
    assert "not authorized" in card["body"][0]["text"].lower()
