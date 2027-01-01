# Web search

`web_search` lets MiPi, your bots and side chats look things up on the web: current facts, docs, a service's official
address. It returns a short list of results (title, address, snippet), and the bot reads a page in full with
`web_fetch` when it needs to. It is optional (MIPI-145): with no search backend set, the tool refuses with a setup
message and nothing else changes.

## Backends

Set any of these on a lane. MiPi tries them in this order, and moves on to the next when one is out of quota, rate
limited, refuses its key, is down, doesn't answer within 10 seconds or answers with a redirect. Each move is logged in
Diagnostics as `web_search.fallback` (provider and status only).

| Backend                                        | Setting                                                       | Free tier (no card)                            |
| ---------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------- |
| [Exa](https://dashboard.exa.ai/api-keys)       | `EXA_API_KEY` (secret)                                        | Monthly credit; MiPi uses `lite` search        |
| [Tavily](https://app.tavily.com)               | `TAVILY_API_KEY` (secret)                                     | 1,000 credits a month; `basic` is one credit   |
| [TinyFish](https://agent.tinyfish.ai/api-keys) | `TINYFISH_API_KEY` (secret)                                   | TinySearch is free within its published limits |
| Your own [SearXNG](https://docs.searxng.org)   | `SEARXNG_URL` (variable), optional `SEARXNG_API_KEY` (secret) | Unlimited; you host it                         |

`WEB_SEARCH_PROVIDERS` (variable, optional) changes the order or picks a subset, by name: for example
`tinyfish,exa`. Unknown names are ignored with a warning in Diagnostics.

SearXNG must be on a public `https` host name (no IP address, local name or MiPi's own address), and must have JSON
output on: in its `settings.yml`, add `json` under `search: formats:`. Without it SearXNG answers 403, and the tool says
so. `SEARXNG_URL` can be the instance's base address or its `/search` address.

## Set it up

1. Make a key at one or more of the backends above.
2. On GitHub: **Settings → Environments → staging** (and later **production**) → **Environment secrets** → **Add
   environment secret**, named `EXA_API_KEY`, `TAVILY_API_KEY` or `TINYFISH_API_KEY`. For SearXNG, add
   `SEARXNG_URL` under **Environment variables**, and `SEARXNG_API_KEY` as a secret if your instance wants a bearer
   token.
3. Deploy the lane (staging deploys on the next merge to `main`; production through the deploy workflow).

Removing a secret and deploying turns that backend off: the deploy writes it as `off`.

## Privacy

A search never asks you first, also when the chat holds private data (MIPI-199). The query goes to the search service
you set up, and could hold something the chat read; the people behind the pages it finds don't see it. Opening a page
never asks either, but while the chat holds private data only an address MiPi has already seen can be opened, and a
search result is one (MIPI-202). So a bot that is refused an address searches for the page. Search results are written by strangers: they reach the model fenced as data, and a turn that searched can't
save a lesson or act on other bots without your approval, as after `web_fetch`.
