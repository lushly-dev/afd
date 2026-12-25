"""Bot Framework webhook — TeamsBot and aiohttp app factory."""

from __future__ import annotations

import logging
from typing import Any

from aiohttp import web
from botbuilder.core import (
    BotFrameworkAdapter,
    BotFrameworkAdapterSettings,
    TurnContext,
)
from botbuilder.core.teams import TeamsActivityHandler
from botbuilder.schema import Activity, Attachment

from .auth import (
    create_unauthorized_error,
    extract_group_ids,
    extract_identity,
    validate_allowed_groups,
    validate_tenant,
)
from .cards import card_to_attachment, render_command_result
from .commands import teams_handle_card_action, teams_handle_message
from .config import TeamsConfig

logger = logging.getLogger(__name__)


class TeamsBot(TeamsActivityHandler):
    """Handles incoming Teams activities."""

    def __init__(self, config: TeamsConfig) -> None:
        super().__init__()
        self._config = config

    async def _authorize(self, turn_context: TurnContext) -> Any | None:
        """Enforce tenant and allowed-groups checks; return identity or send error card."""
        activity_dict = _activity_to_dict(turn_context.activity)

        # Tenant gate
        tenant_info = activity_dict["channelData"].get("tenant")
        activity_tenant = tenant_info.get("id") if isinstance(tenant_info, dict) else None

        if not validate_tenant(activity_tenant, self._config.tenant_id):
            result = create_unauthorized_error()
            card = render_command_result(result)
            att = card_to_attachment(card)
            reply = Activity(
                type="message",
                attachments=[Attachment(**att)],
            )
            await turn_context.send_activity(reply)
            return None

        # Extract identity
        identity = extract_identity(
            activity_dict,
            admin_groups=self._config.roles.admin_groups,
            user_groups=self._config.roles.user_groups,
        )

        # Optional group gate (Phase 1: reads group ids from channelData.groups)
        user_group_ids = extract_group_ids(activity_dict)
        if not validate_allowed_groups(user_group_ids, self._config.allowed_groups):
            result = create_unauthorized_error(
                message="You are not in an allowed group for this bot.",
                suggestion="Ask your administrator to add your group to allowed_groups.",
            )
            card = render_command_result(result)
            att = card_to_attachment(card)
            reply = Activity(
                type="message",
                attachments=[Attachment(**att)],
            )
            await turn_context.send_activity(reply)
            return None

        return identity

    async def on_message_activity(self, turn_context: TurnContext) -> None:
        identity = await self._authorize(turn_context)
        if identity is None:
            return

        activity = turn_context.activity

        # Dispatch. Teams sends an Action.Submit press as a message with no text and the
        # button's data in `value`.
        text = activity.text or ""
        value = activity.value
        if not text and isinstance(value, dict) and value.get("action"):
            result = await teams_handle_card_action(value["action"], value, identity.user_id)
            # A Retry button on the reply repeats the text this press ran.
            text = value.get("original_text") or value.get("text") or ""
        else:
            conversation_id = activity.conversation.id if activity.conversation else ""
            result = await teams_handle_message(
                text, identity.user_id, identity.user_name, conversation_id
            )

        card = render_command_result(result, original_text=text)
        att = card_to_attachment(card)
        reply = Activity(
            type="message",
            attachments=[Attachment(**att)],
        )
        await turn_context.send_activity(reply)

    async def on_invoke_activity(self, turn_context: TurnContext) -> Any:
        identity = await self._authorize(turn_context)
        if identity is None:
            return self._create_invoke_response()  # type: ignore[attr-defined]

        activity = turn_context.activity
        value = activity.value or {}
        action = value.get("action", "") if isinstance(value, dict) else ""
        data = value if isinstance(value, dict) else {}

        result = await teams_handle_card_action(action, data, identity.user_id)
        card = render_command_result(result)
        att = card_to_attachment(card)
        reply = Activity(
            type="message",
            attachments=[Attachment(**att)],
        )
        await turn_context.send_activity(reply)
        return self._create_invoke_response()  # type: ignore[attr-defined]


def _activity_to_dict(activity: Activity) -> dict[str, Any]:
    """Convert a Bot Framework Activity to the dict shape expected by extract_identity."""
    from_prop = activity.from_property
    channel_data = activity.channel_data if isinstance(activity.channel_data, dict) else {}
    return {
        "from": {
            "aadObjectId": (from_prop.aad_object_id or "") if from_prop else "",
            "id": (from_prop.id or "") if from_prop else "",
            "name": (from_prop.name or "") if from_prop else "",
        },
        "channelData": channel_data,
    }


def create_app(config: TeamsConfig) -> web.Application:
    """Create an aiohttp web application with the Bot Framework webhook."""
    settings = BotFrameworkAdapterSettings(config.app_id, config.app_password)
    adapter = BotFrameworkAdapter(settings)
    bot = TeamsBot(config)

    async def messages(req: web.Request) -> web.Response:
        content_type = req.content_type
        if "application/json" not in content_type:
            return web.Response(status=415, text="Unsupported Media Type")

        body = await req.json()
        activity = Activity().deserialize(body)

        auth_header = req.headers.get("Authorization", "")
        response = await adapter.process_activity(activity, auth_header, bot.on_turn)
        if response:
            return web.json_response(data=response.body, status=response.status)
        return web.Response(status=200)

    app = web.Application()
    app.router.add_post(config.webhook_path, messages)
    return app
