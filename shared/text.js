export function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export function htmlToText(html = "") {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#039;/gi, "'")
    .replace(/\s+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function normalizeSpace(value = "") {
  return String(value).replace(/\s+/g, " ").trim();
}

export function truncate(value = "", max = 1000) {
  const text = String(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

export function sanitizeFolderName(value = "") {
  const cleaned = normalizeSpace(value)
    .replace(/[\/\\:*?"<>|]/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || "Unknown Journal";
}

export function makeTagKey(label = "") {
  const normalized = String(label)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[()<>}{/%*"'\s]+/g, "-")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
  return normalized || "academic-paper";
}

export function extractEmail(value = "") {
  const match = String(value).match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return match ? match[0].toLowerCase() : "";
}

export function extractDomain(value = "") {
  const email = extractEmail(value);
  if (email) {
    return email.split("@").pop();
  }
  const hostMatch = String(value).match(/\b([a-z0-9-]+\.)+[a-z]{2,}\b/i);
  return hostMatch ? hostMatch[0].toLowerCase() : "";
}

export function ymd(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function stableHash(value = "") {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) {
    hash = (hash * 33) ^ value.charCodeAt(i);
  }
  return (hash >>> 0).toString(16);
}
