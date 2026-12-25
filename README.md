# dsh-ai-consult

Companion DSH plugin that exposes the AI accounts connected through
`dsh-plugin-subscriptions` to any agent as a plain text consultation tool.

It does not store credentials and does not implement its own login flow. Log
in once in **Settings → Subscriptions**; this plugin then adds:

- `ai_catalog` — list the registered provider routes and the model ids each
  provider advertises. With `provider`, list that provider's models.
- `ask_ai` — send one prompt to an exact provider/model route and return only
  the final text answer. The remote model gets no tools, no workspace access
  and no conversation history beyond the prompt and optional system
  instruction.

For image generation, use the `image_generate` tool supplied by the
Subscriptions plugin (ChatGPT `gpt-image-2` and Grok
`grok-imagine-image-2.0`). `x_search` and `video_generate` come from the same
plugin.

## 安装与启用

1. 在 DSH 的「设置 → 订阅」（`dsh-plugin-subscriptions`）里登录至少一个 AI 账号。
2. 通过 DSH 的插件管理安装本仓库并启用。本插件只注册工具，没有自己的设置页。
3. 新会话里直接调用 `ai_catalog` / `ask_ai`；不需要在别处重复配置密钥。

本仓库只负责调用已经注册的 LLM 路由，不包含任何账号凭据，也不实现登录流程。

## Provider routes

The route is the provider id reported by `ai_catalog` / the model picker:

- ChatGPT (Codex): `codex`
- Claude: `claude`
- Grok: `grok`
- Gemini (Google AI Ultra): `google-ai-ultra`
- GitHub Copilot: `copilot`
- Kimi: `kimi`
- GLM: `glm`
- Qwen: `qwen`

Common aliases (`chatgpt`/`openai` → `codex`, `gemini` → `google-ai-ultra`,
`xai` → `grok`) are accepted only when that route is registered. Other
providers configured in the profile are also accepted by their provider id.

## Model locking

The first time `ask_ai` uses a provider it pins that provider to one model and
records the choice in `$DSH_HOME/plugins/ai-consult/locks.json` (default
`~/.dsh/plugins/ai-consult/locks.json`). Later calls use that pinned model even
when `model` is omitted, and passing a different `model` is rejected. An
explicit first choice is validated against the provider's live catalog before
it is pinned.

To change a locked model, delete the lock entry (or the whole `locks.json`)
and call `ask_ai` again without `model`. Locking is per provider in this
plugin; the Subscriptions plugin's own model picker (used for normal chat
sessions) still lets you choose any visible model there.

## Limits

- The consulted model is stateless: every `ask_ai` call is a fresh request.
- The answer is limited by the selected provider's quota and models. If the
  provider is not logged in, the tool surfaces the error instead of guessing.
- The plugin is Host-only. It has no settings page of its own; account login,
  model visibility, and usage dashboards live in **Settings → Subscriptions**.
