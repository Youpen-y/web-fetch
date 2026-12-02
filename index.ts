/**
 * Web Fetch Extension for Pi
 *
 * Gives Pi read-only web access with one capability:
 *   FETCH — read a URL's content as clean markdown
 *
 * Backends (all keyless):
 *   fetch_url → Jina Reader (r.jina.ai), free, no API key
 *               └ fallback: direct fetch + cheerio HTML-to-text
 *
 * The classic insight: fetching a URL's content is a trivial, keyless step.
 * Pi's own LLM is the reasoning layer — no second LLM / subscription needed.
 *
 * Long pages are returned in chunks snapped to paragraph boundaries (never cut
 * mid-paragraph or mid-code-block). Callers page forward by passing the
 * returned `end` as the next `offset`.
 *
 * Tools:
 *   fetch_url — retrieve a URL's content as markdown
 */

import { keyHint, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { load } from "cheerio";

// ─── Constants ────────────────────────────────────────────────

const READER_BASE = "https://r.jina.ai/";
const FETCH_MAX_CHARS = 20000;
/** Lines shown when a fetch_url result is collapsed in the TUI. */
const FETCH_PREVIEW_LINES = 20;
const TIMEOUT_MS = 30_000;

// ─── Helpers ──────────────────────────────────────────────────

/** Ensure a URL has a protocol. */
function normalizeUrl(url: string): string {
  const u = url.trim();
  if (!/^https?:\/\//i.test(u)) return "https://" + u;
  return u;
}

/** Fetch text from a URL via Node fetch, aborting after TIMEOUT_MS. */
async function httpText(url: string, headers: Record<string, string> = {}): Promise<{ ok: boolean; status: number; text: string }> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "pi-web-fetch/1.0", ...headers },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch (e: any) {
    return { ok: false, status: 0, text: e?.message || String(e) };
  }
}

// ─── Fetch backend: Jina Reader (free, no key) ────────────────

/** A chunk sliced from a longer document, with position metadata for paging. */
interface TextSlice {
  content: string;
  start: number;   // inclusive char offset actually returned
  end: number;     // exclusive char offset (use as the next `offset`)
  total: number;   // full document length
  hasNext: boolean; // more content beyond `end`
}

/**
 * Slice text to [offset, offset+maxChars), snapping the end backward to the
 * nearest paragraph break ("\n\n") so we never cut mid-paragraph or mid-code-block.
 * Callers page forward by passing the returned `end` as the next `offset`.
 */
function sliceText(text: string, offset: number, maxChars: number): TextSlice {
  const total = text.length;
  if (offset >= total) {
    return { content: "", start: total, end: total, total, hasNext: false };
  }
  const start = offset;
  let end = Math.min(start + maxChars, total);
  // Snap end back to a paragraph boundary, but only if it keeps >= 50% of the
  // requested window (don't throw away most of the chunk just to align).
  if (end < total) {
    const lastBreak = text.lastIndexOf("\n\n", end);
    if (lastBreak > start + Math.floor(maxChars * 0.5)) {
      end = lastBreak + 2; // include the "\n\n" so the next chunk starts clean
    }
  }
  return { content: text.slice(start, end), start, end, total, hasNext: end < total };
}

/**
 * Jina Reader: fetch a URL and return clean markdown.
 * Free, no API key required (rate-limited on the free tier).
 */
async function jinaReader(url: string, offset: number, maxChars: number): Promise<TextSlice> {
  const res = await httpText(READER_BASE + normalizeUrl(url), { "X-Retain-Images": "none" });
  if (!res.ok) {
    throw new Error(`Jina Reader HTTP ${res.status || "(network error)"}: ${res.text.slice(0, 200)}`);
  }
  return sliceText(res.text, offset, maxChars);
}

// ─── Fallback: Direct fetch + HTML-to-text ────────────────────

/**
 * Simple HTML-to-text conversion for fallback when Jina Reader is unreachable.
 * Uses cheerio for proper DOM parsing, strips unwanted elements, extracts
 * from main content area, and returns clean readable text.
 */
function htmlToText(html: string, baseUrl?: string): string {
  const $ = load(html);

  // Remove unwanted elements
  $('script, style, nav, header, footer, aside, noscript, svg, form, .sidebar, nav, .nav, .footer, .header, [role="navigation"]').remove();

  // Find best content container: main > article > [role=main] > .content > body
  let container = $('main, article, [role="main"], .post-content, .article-content, .content, #content, body').first();
  if (!container.length) container = $('body');

  // Headings → markdown-style prefix
  container.find('h1').prepend('# ');
  container.find('h2').prepend('## ');
  container.find('h3, h4').prepend('### ');
  container.find('h5, h6').prepend('#### ');

  // List items → bullet prefix
  container.find('li').each(function () {
    const parent = $(this).parent();
    const prefix = parent.is('ol') ? '1. ' : '* ';
    $(this).prepend(prefix);
  });

  // Table cells → pipe separation
  container.find('td, th').each(function () {
    $(this).append(' | ');
  });

  // Block elements → newline after
  container.find('h1, h2, h3, h4, h5, h6, p, div, li, tr, pre, br, hr, blockquote, section, details, summary, dl, dt, dd').each(function () {
    $(this).append('\n');
  });

  // Links → text [url]
  // Remove skip-to-content / accessibility-only links (href starts with #)
  container.find('a[href^="#"]').remove();

  // Resolve relative URL against base
  function resolveUrl(href: string): string {
    if (!baseUrl) return href;
    try {
      return new URL(href, baseUrl).href;
    } catch {
      return href;
    }
  }

  // Links → text [url] (resolve relative URLs)
  container.find('a[href]').each(function () {
    const href = $(this).attr('href')!;
    const text = $(this).text().trim();
    if (href && text && href !== text && !href.startsWith('#') && !href.startsWith('javascript:')) {
      $(this).replaceWith(text + ' [' + resolveUrl(href) + ']');
    }
  });

  // Images → alt text
  container.find('img[alt]').each(function () {
    const alt = $(this).attr('alt')!.trim();
    if (alt) {
      $(this).replaceWith('[img: ' + alt + ']');
    }
  });

  // Get text and clean up whitespace
  let text = container.text();

  text = text
    .replace(/[ \t]+\n/g, '\n')      // trailing spaces before newline
    .replace(/\n[ \t]+/g, '\n')      // leading spaces after newline
    .replace(/[ \t]+/g, ' ')           // collapse inline spaces
    .replace(/\n{3,}/g, '\n\n')        // max 2 consecutive newlines
    .replace(/^[ \t]+|[ \t]+$/gm, '') // trim per line (not \s — don't eat newlines)
    .replace(/\| \n/g, '\n')           // clean trailing pipe before newline
    .trim();

  return text;
}

/**
 * Direct fetch fallback: fetch the URL directly and extract text content.
 * Used when Jina Reader is unreachable.
 */
async function directFetch(url: string, offset: number, maxChars: number): Promise<TextSlice> {
  const res = await httpText(normalizeUrl(url), {
    "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  });
  if (!res.ok) {
    throw new Error(`Direct HTTP ${res.status}: ${res.text.slice(0, 200)}`);
  }
  const text = htmlToText(res.text, url);
  return sliceText(text, offset, maxChars);
}

// ─── Error helper ─────────────────────────────────────────────

function errorResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true as const,
    details: {},
  };
}

// ─── Main Extension ───────────────────────────────────────────

export default function webFetch(pi: ExtensionAPI) {

  // ── fetch_url ──────────────────────────────────────────────

  pi.registerTool({
    name: "fetch_url",
    label: "Fetch URL",
    description:
      "Retrieve the content of a web page as clean text (via Jina Reader with direct-fetch fallback, free, no API key). " +
      "Use this whenever the user wants the contents of a specific page or URL. " +
      "Long pages are returned in chunks: if truncated, re-call with the returned `end` as `offset` to page through the rest.",
    promptSnippet: "Read a web page's content as markdown",
    promptGuidelines: [
      "Use fetch_url to read the full content of any URL the user provides or references.",
      "fetch_url works without an API key (via Jina Reader).",
      "If a page is truncated (hasNext), re-call fetch_url with offset=<the returned `end`> to read the remainder chunk by chunk.",
    ],
    parameters: Type.Object({
      url: Type.String({ description: "URL to fetch (http/https). Bare domains are prefixed with https://." }),
      max_length: Type.Optional(Type.Integer({ description: "Max characters to return per chunk (default 20000)", minimum: 500, maximum: 100000 })),
      offset: Type.Optional(Type.Integer({ description: "Character offset to start reading from (for continuing long pages). Pass the `end` value returned by a previous call.", minimum: 0 })),
    }),
    renderCall(args, theme, context) {
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const u = (args.url ?? "").trim();
      const display = u ? normalizeUrl(u) : theme.fg("toolOutput", "...");
      text.setText(theme.fg("toolTitle", theme.bold("Fetch: ")) + display);
      return text;
    },
    renderResult(result, options, theme, context) {
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const full = result.content
        .map((c) => (c.type === "text" ? c.text : ""))
        .join("");
      // Expanded (or empty): show everything.
      if (options.expanded || !full) {
        text.setText(theme.fg("toolOutput", full));
        return text;
      }
      // Collapsed: preview the first lines, with a hint to expand.
      const lines = full.split("\n");
      const shown = lines.slice(0, FETCH_PREVIEW_LINES);
      const hidden = lines.length - shown.length;
      let body = shown.map((l) => theme.fg("toolOutput", l)).join("\n");
      if (hidden > 0) {
        body += `${theme.fg("muted", `\n... (${hidden} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
      }
      text.setText(body);
      return text;
    },
    async execute(_id, params) {
      const url = (params.url || "").trim();
      if (!url) return errorResult("❌ URL must not be empty");

      const maxChars = params.max_length || FETCH_MAX_CHARS;
      const offset = params.offset || 0;
      let slice: TextSlice;

      try {
        slice = await jinaReader(url, offset, maxChars);
      } catch (e: any) {
        // Jina Reader unreachable → fall back to a direct fetch
        try {
          slice = await directFetch(url, offset, maxChars);
        } catch (e2: any) {
          return errorResult(`❌ Fetch failed (${url}): ${e2.message || e.message || e2}`);
        }
      }

      let note = "";
      if (slice.total > 0 && slice.hasNext) {
        note = `\n\n✂️ [Read ${slice.start}–${slice.end} of ${slice.total} chars. To continue, set offset=${slice.end}]`;
      } else if (slice.start > 0 && slice.content === "") {
        note = `\n\nℹ️ offset=${offset} is past the end of the document (${slice.total} chars); nothing more to read.`;
      } else if (slice.start > 0) {
        note = `\n\n✅ [Read ${slice.start}–${slice.end} of ${slice.total} chars; reached the end]`;
      }

      return {
        content: [{
          type: "text",
          text: `${slice.content}${note}`,
        }],
        details: {
          url: normalizeUrl(url),
          total: slice.total,
          offset: slice.start,
          end: slice.end,
          hasNext: slice.hasNext,
          returned: slice.content.length,
        },
      };
    },
  });
}
