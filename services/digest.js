import { getState, rememberGeneratedDigest, updateStats } from "../shared/storage.js";
import { escapeHtml, htmlToText, normalizeSpace, stableHash, truncate, ymd } from "../shared/text.js";
import { createSummarizer, PaperEnricher } from "./ai.js";
import { classifyWithHeuristics, deriveSourceKey } from "./classifier.js";
import { ensureDigestFolder, listJournalFolders } from "./folders.js";
import { collectMessageList } from "./messageLists.js";
import { buildMessageContext } from "./messageContent.js";
import { InterestRanker } from "./interestRanker.js";

const DOI_PATTERN = /\b10\.\d{4,9}\/[-._;()/:a-z0-9]+\b/gi;
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"')]+/gi;
const EVENT_PATTERN = /\b(event|webinar|conference|seminar|workshop|deadline|call for papers|cfp|symposium)\b/i;

export async function runDailyDigest(settings, targetDate = getYesterday()) {
  const state = await getState();
  const dateKey = ymd(targetDate);
  if (state.generatedDigests[dateKey]) {
    return {
      status: "already-generated",
      dateKey,
      targetFolderId: state.generatedDigests[dateKey].targetFolderId || ""
    };
  }

  const range = dayRange(targetDate);
  const journalRoots = await listJournalFolders(settings);
  const digestFolder = await ensureDigestFolder(settings);
  const messages = [];

  for (const root of journalRoots) {
    const messageList = await messenger.messages.query({
      folderId: root.id,
      includeSubFolders: true,
      fromDate: range.start,
      toDate: range.end,
      messagesPerPage: 100
    });
    messages.push(...await collectMessageList(messageList));
  }

  const uniqueMessages = dedupeBy(messages, (message) => message.headerMessageId || `${message.folder?.id}:${message.id}`);
  const papersByKey = new Map();
  const events = [];
  const journalSet = new Set();
  const summarizer = createSummarizer(settings);
  const enricher = new PaperEnricher();
  const ranker = new InterestRanker();

  for (const message of uniqueMessages) {
    const context = await buildMessageContext(message, settings);
    const source = deriveSourceKey(context);
    if (state.digestExclusions[source.sourceKey]) {
      continue;
    }

    const journal = inferJournalForDigest(context);
    journalSet.add(journal);

    const parsedPapers = parsePapersFromMessage(context, journal);
    for (const paper of parsedPapers) {
      const enriched = await enricher.enrich(paper, settings);
      enriched.summary = await summarizer.summarizePaper(enriched, settings);
      papersByKey.set(paperIdentity(enriched), enriched);
    }

    if (EVENT_PATTERN.test(context.textExcerpt)) {
      events.push({
        subject: message.subject || "",
        journal,
        date: message.date ? new Date(message.date) : null,
        excerpt: truncate(context.textExcerpt, 280)
      });
    }
  }

  const papers = await ranker.rank([...papersByKey.values()], settings);
  if (!papers.length && !settings.generateEmptyDigest) {
    await updateStats({ lastError: "", digestGenerated: state.stats.digestGenerated });
    return { status: "skipped-empty", dateKey, messageCount: uniqueMessages.length };
  }

  const html = renderDigestHtml({
    dateKey,
    messageCount: uniqueMessages.length,
    journalCount: journalSet.size,
    papers,
    events
  });
  const subject = `学术论文简报 ${dateKey}`;
  const messageId = `<academic-digest-${dateKey}-${stableHash(subject)}@academic-journal-assistant.local>`;
  const eml = buildEml({ subject, messageId, html });

  let imported = false;
  try {
    const file = new File([eml], `academic-digest-${dateKey}.eml`, {
      type: "message/rfc822"
    });
    await messenger.messages.import(file, digestFolder, {
      read: false,
      tags: []
    });
    imported = true;
  } catch (error) {
    if (!String(error?.message || error).includes("Message-ID")) {
      throw error;
    }
    console.info("Digest already exists for", dateKey);
  }

  await rememberGeneratedDigest(dateKey, {
    subject,
    messageId,
    targetFolderId: digestFolder.id,
    imported
  });
  if (imported) {
    await updateStats({
      digestGenerated: state.stats.digestGenerated + 1,
      lastError: ""
    });
  } else {
    await updateStats({ lastError: "" });
  }

  return {
    status: "generated",
    dateKey,
    messageCount: uniqueMessages.length,
    paperCount: papers.length,
    targetFolderId: digestFolder.id
  };
}

export function getYesterday() {
  const date = new Date();
  date.setDate(date.getDate() - 1);
  return date;
}

export function nextDigestDelayMinutes(timeText) {
  const [hour, minute] = String(timeText || "08:00").split(":").map((value) => Number(value));
  const now = new Date();
  const next = new Date(now);
  next.setHours(Number.isFinite(hour) ? hour : 8, Number.isFinite(minute) ? minute : 0, 0, 0);
  if (next <= now) {
    next.setDate(next.getDate() + 1);
  }
  return Math.max(1, Math.ceil((next.getTime() - now.getTime()) / 60000));
}

function parsePapersFromMessage(context, journal) {
  const text = context.text || htmlToText(context.html);
  const lines = text.split(/\n+/).map(normalizeSpace).filter((line) => line.length > 8);
  const dois = Array.from(new Set(text.match(DOI_PATTERN) || []));
  const urls = Array.from(new Set(text.match(URL_PATTERN) || []));
  const papers = [];

  for (const doi of dois) {
    const index = lines.findIndex((line) => line.toLowerCase().includes(doi.toLowerCase()));
    const title = findNearestTitle(lines, index) || context.header.subject || doi;
    papers.push({
      title,
      authors: findNearestAuthors(lines, index),
      journal,
      date: context.header.date || "",
      doi,
      url: urls.find((url) => url.toLowerCase().includes(doi.toLowerCase())) || "",
      abstract: findAbstract(lines, index),
      sourceMessageId: context.header.id,
      headerMessageId: context.headers["message-id"]?.[0] || ""
    });
  }

  if (!papers.length && classifyWithHeuristics(context).confidence >= 0.45) {
    papers.push({
      title: context.header.subject || "Untitled academic update",
      authors: "",
      journal,
      date: context.header.date || "",
      doi: "",
      url: urls[0] || "",
      abstract: truncate(context.textExcerpt, 360),
      sourceMessageId: context.header.id,
      headerMessageId: context.headers["message-id"]?.[0] || ""
    });
  }

  return papers;
}

function renderDigestHtml({ dateKey, messageCount, journalCount, papers, events }) {
  const relevant = papers.filter((paper) => paper.relevant);
  const byJournal = Map.groupBy
    ? Map.groupBy(papers, (paper) => paper.journal || "Unknown Journal")
    : groupBy(papers, (paper) => paper.journal || "Unknown Journal");

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #202124; line-height: 1.5; }
    h1 { font-size: 24px; margin: 0 0 16px; }
    h2 { border-bottom: 1px solid #d8dee4; font-size: 18px; padding-bottom: 6px; margin-top: 26px; }
    h3 { font-size: 16px; margin: 18px 0 8px; }
    .stats { display: table; border-collapse: collapse; margin: 12px 0 20px; }
    .stat { display: table-cell; border: 1px solid #d8dee4; padding: 8px 14px; min-width: 110px; }
    .label { color: #5f6368; font-size: 12px; }
    .value { font-size: 20px; font-weight: 700; }
    .paper { margin: 14px 0; padding-bottom: 12px; border-bottom: 1px solid #eef1f4; }
    .meta { color: #5f6368; font-size: 13px; }
    .summary { background: #f6f8fa; padding: 8px 10px; margin-top: 8px; }
    a { color: #0b57d0; }
  </style>
</head>
<body>
  <h1>学术论文简报：${escapeHtml(dateKey)}</h1>
  <div class="stats">
    <div class="stat"><div class="label">期刊数</div><div class="value">${journalCount}</div></div>
    <div class="stat"><div class="label">邮件数</div><div class="value">${messageCount}</div></div>
    <div class="stat"><div class="label">论文条目</div><div class="value">${papers.length}</div></div>
    <div class="stat"><div class="label">可能相关</div><div class="value">${relevant.length}</div></div>
  </div>
  ${renderRelevant(relevant)}
  ${renderJournalGroups(byJournal)}
  ${renderEvents(events)}
</body>
</html>`;
}

function renderRelevant(papers) {
  if (!papers.length) {
    return `<h2>可能与你兴趣相关</h2><p>暂无明显匹配用户画像的条目。</p>`;
  }
  return `<h2>可能与你兴趣相关</h2>${papers.map(renderPaper).join("")}`;
}

function renderJournalGroups(groups) {
  let html = "<h2>按期刊分组</h2>";
  for (const [journal, papers] of groups.entries()) {
    html += `<h3>${escapeHtml(journal)}</h3>${papers.map(renderPaper).join("")}`;
  }
  return html;
}

function renderEvents(events) {
  if (!events.length) {
    return `<h2>会议/讲座/活动</h2><p>昨日未识别到活动类信息。</p>`;
  }
  return `<h2>会议/讲座/活动</h2>${events.map((event) => `
    <div class="paper">
      <strong>${escapeHtml(event.subject)}</strong>
      <div class="meta">${escapeHtml(event.journal)}</div>
      <p>${escapeHtml(event.excerpt)}</p>
    </div>`).join("")}`;
}

function renderPaper(paper) {
  const doi = paper.doi ? `<span>DOI: ${escapeHtml(paper.doi)}</span>` : "";
  const link = paper.url ? `<a href="${escapeHtml(paper.url)}">链接</a>` : "";
  return `<div class="paper">
    <strong>${escapeHtml(paper.title)}</strong>
    <div class="meta">${escapeHtml(paper.authors || "作者未识别")} · ${escapeHtml(paper.journal || "")} · relevance ${escapeHtml(String(paper.relevanceScore ?? 0))}</div>
    <div class="meta">${doi} ${link}</div>
    ${paper.abstract ? `<p>${escapeHtml(truncate(paper.abstract, 420))}</p>` : ""}
    <div class="summary">${escapeHtml(paper.summary || "")}</div>
  </div>`;
}

function buildEml({ subject, messageId, html }) {
  const now = new Date().toUTCString();
  return [
    `Subject: ${encodeMimeHeader(subject)}`,
    `Message-ID: ${messageId}`,
    `Date: ${now}`,
    "From: Academic Journal Assistant <digest@academic-journal-assistant.local>",
    "MIME-Version: 1.0",
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    html
  ].join("\r\n");
}

function encodeMimeHeader(value) {
  if (/^[\x00-\x7F]*$/.test(value)) {
    return value;
  }

  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return `=?UTF-8?B?${btoa(binary)}?=`;
}

function inferJournalForDigest(context) {
  return context.header.folder?.name || classifyWithHeuristics(context).journalName || "Unknown Journal";
}

function paperIdentity(paper) {
  if (paper.doi) {
    return `doi:${paper.doi.toLowerCase()}`;
  }
  if (paper.url) {
    return `url:${paper.url.toLowerCase()}`;
  }
  return `title:${normalizeSpace(paper.title).toLowerCase()}`;
}

function findNearestTitle(lines, index) {
  const start = Math.max(0, index - 5);
  for (let i = index; i >= start; i--) {
    const line = lines[i] || "";
    if (line.length >= 12 && line.length <= 180 && !/doi|http|abstract/i.test(line)) {
      return line;
    }
  }
  return "";
}

function findNearestAuthors(lines, index) {
  const end = Math.min(lines.length - 1, index + 3);
  for (let i = Math.max(0, index - 2); i <= end; i++) {
    const line = lines[i] || "";
    if (/(,| and |;).{3,}/i.test(line) && !/doi|http|abstract/i.test(line)) {
      return line;
    }
  }
  return "";
}

function findAbstract(lines, index) {
  const end = Math.min(lines.length, index + 8);
  for (let i = Math.max(0, index - 1); i < end; i++) {
    const line = lines[i] || "";
    if (/abstract|summary/i.test(line)) {
      return lines.slice(i, Math.min(lines.length, i + 3)).join(" ");
    }
  }
  return "";
}

function dayRange(date) {
  const start = new Date(date);
  start.setHours(0, 0, 0, 0);
  const end = new Date(date);
  end.setHours(23, 59, 59, 999);
  return { start, end };
}

function dedupeBy(items, keyFn) {
  const map = new Map();
  for (const item of items) {
    map.set(keyFn(item), item);
  }
  return [...map.values()];
}

function groupBy(items, keyFn) {
  const map = new Map();
  for (const item of items) {
    const key = keyFn(item);
    if (!map.has(key)) {
      map.set(key, []);
    }
    map.get(key).push(item);
  }
  return map;
}
