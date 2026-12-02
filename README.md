# web-fetch

A [pi](https://pi.dev) extension that gives the agent **read-only URL fetching** — no API keys, no paid subscriptions.

It exposes one tool:

| Capability | What it does | Backend |
|---|---|---|
| `fetch_url` | Read a URL's content as clean markdown | **Jina Reader** → direct-fetch + `cheerio` fallback |

Pi's own LLM is the reasoning layer — there is no second provider to pay for.

---

## Why this backend?

The Jina Reader (`r.jina.ai`) is free and keyless and returns clean markdown for most pages. When it is unreachable, the tool falls back to fetching the page directly and extracting readable text with `cheerio` (HTML stripped to markdown-style text with resolved links, heading prefixes, and list/table formatting).

Everything here is **keyless by design**.

---

## Tools

### `fetch_url`

> Retrieve a web page as clean markdown. Free, no API key.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `url` | string | yes | — | URL to fetch (`http`/`https`). Bare domains are prefixed with `https://`. |
| `max_length` | integer | no | `20000` | Max characters returned per chunk (500–100000). |
| `offset` | integer | no | `0` | Character offset to start reading from — pass the `end` value from a previous call to page through long pages. |

Long pages are returned in chunks snapped to paragraph boundaries (never cut mid-paragraph or mid-code-block). When more content remains, the result includes a note like:

```
✂️ [Read 0–20000 of 48213 chars. To continue, set offset=20000]
```

If the primary backend (Jina Reader) is unreachable, the tool falls back to fetching the page directly and extracting text with `cheerio` (HTML stripped to readable markdown with resolved links, heading prefixes, and list/table formatting).

---

## Installation

Drop this directory into `~/.pi/agent/extensions/` and install dependencies:

```bash
cd ~/.pi/agent/extensions/web-fetch
npm install
```

The extension works out of the box (Jina Reader + direct-fetch fallback) — no configuration needed.

---

## License

MIT
