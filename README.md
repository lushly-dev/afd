# Loam Mail attachment walkthrough for #6441

Can you tell what file will leave with the message, and remove it without losing your text?

The Mail desktop test uses a scripted server and made-up mail. These WebKit captures show the same actions at desktop and phone viewport sizes. Each question is scrolled to the attachment and canceled. The automated send test separately checks the complete file received by scripted SMTP.

| View | Attach | Remove | Attach again and ask to send |
| --- | --- | --- | --- |
| Desktop message | [Attached](desktop-draft-attached.png) | [Removed](desktop-draft-removed.png) | [Question](desktop-draft-question.png) |
| Desktop reply | [Attached](desktop-reply-attached.png) | [Removed](desktop-reply-removed.png) | [Question](desktop-reply-question.png) |
| Phone message | [Attached](phone-draft-attached.png) | [Removed](phone-draft-removed.png) | [Question](phone-draft-question.png) |
| Phone reply | [Attached](phone-reply-attached.png) | [Removed](phone-reply-removed.png) | [Question](phone-reply-question.png) |
