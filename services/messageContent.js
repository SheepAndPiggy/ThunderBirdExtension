import { htmlToText, normalizeSpace, truncate } from "../shared/text.js";

export async function buildMessageContext(messageHeader, settings = {}) {
  let full;
  try {
    full = await messenger.messages.getFull(messageHeader.id, {
      decodeContent: true
    });
  } catch (error) {
    console.warn("getFull failed; using header-only context.", {
      messageId: messageHeader.id,
      subject: messageHeader.subject,
      error
    });
    full = { headers: {}, parts: [] };
  }
  const headers = normalizeHeaders(full.headers || {});
  const inline = await getInlineParts(messageHeader.id, full);
  const html = inline.html.join("\n\n");
  const text = inline.text.join("\n\n") || htmlToText(html);
  const maxChars = settings.maxCharsPerEmail || 3000;

  return {
    header: messageHeader,
    full,
    headers,
    html,
    text,
    headersSummary: summarizeHeaders(headers),
    textExcerpt: truncate(normalizeSpace(text), maxChars),
    htmlTextExcerpt: truncate(normalizeSpace(htmlToText(html)), maxChars)
  };
}

export function normalizeHeaders(headers) {
  const result = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const normalizedKey = key.toLowerCase();
    result[normalizedKey] = Array.isArray(value) ? value.map(String) : [String(value)];
  }
  return result;
}

export function getHeader(headers, name) {
  return headers[String(name).toLowerCase()]?.[0] || "";
}

export function getAllHeaderValues(headers, names) {
  return names.flatMap((name) => headers[String(name).toLowerCase()] || []);
}

export function summarizeHeaders(headers) {
  const names = ["list-id", "list-unsubscribe", "message-id", "from", "sender", "reply-to"];
  return names
    .map((name) => {
      const value = getHeader(headers, name);
      return value ? `${name}: ${value}` : "";
    })
    .filter(Boolean)
    .join("\n");
}

async function getInlineParts(messageId, full) {
  try {
    if (messenger.messages.listInlineTextParts) {
      const parts = await messenger.messages.listInlineTextParts(messageId);
      return splitParts(parts);
    }
  } catch (error) {
    console.warn("listInlineTextParts failed, falling back to getFull MIME tree", error);
  }

  const parts = [];
  walkMessagePart(full, parts);
  return splitParts(parts);
}

function walkMessagePart(part, result) {
  if (!part) {
    return;
  }

  if (part.content && /^text\//i.test(part.contentType || "")) {
    result.push({
      contentType: part.contentType,
      content: part.content
    });
  }

  for (const child of part.parts || []) {
    walkMessagePart(child, result);
  }
}

function splitParts(parts) {
  const text = [];
  const html = [];

  for (const part of parts || []) {
    if (/html/i.test(part.contentType || "")) {
      html.push(part.content || "");
    } else if (/plain|text/i.test(part.contentType || "")) {
      text.push(part.content || "");
    }
  }

  return { text, html };
}
