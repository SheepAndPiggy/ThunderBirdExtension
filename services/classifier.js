import { extractDomain, extractEmail, normalizeSpace, sanitizeFolderName } from "../shared/text.js";
import { classifyWithOpenAICompatibleClient } from "./ai.js";
import { getAllHeaderValues, getHeader } from "./messageContent.js";

const JOURNAL_KEYWORDS = [
  "journal",
  "table of contents",
  "toc",
  "articles in press",
  "latest articles",
  "new issue",
  "alert",
  "etoc",
  "contents alert",
  "early view",
  "online first",
  "accepted articles",
  "issue alert",
  "volume",
  "issue",
  "abstract",
  "doi",
  "crossref",
  "pubmed",
  "arxiv",
  "research article",
  "current issue",
  "advance articles"
];

const ACADEMIC_DOMAINS = [
  "nature.com",
  "science.org",
  "cell.com",
  "elsevier.com",
  "sciencedirect.com",
  "springer.com",
  "springernature.com",
  "wiley.com",
  "tandfonline.com",
  "oup.com",
  "cambridge.org",
  "ieee.org",
  "acm.org",
  "mdpi.com",
  "frontiersin.org",
  "plos.org",
  "bmj.com",
  "jamanetwork.com",
  "nejm.org",
  "arxiv.org",
  "biorxiv.org",
  "medrxiv.org",
  "pubmed.ncbi.nlm.nih.gov"
];

export async function classifyMessage(context, settings) {
  if (settings.aiProvider === "openai-compatible" && settings.allowRemoteAI) {
    return classifyWithOpenAICompatible(context, settings);
  }
  return classifyWithHeuristics(context);
}

export function classifyWithHeuristics(context) {
  const subject = context.header.subject || "";
  const author = context.header.author || "";
  const listId = getHeader(context.headers, "list-id");
  const combined = [
    subject,
    author,
    context.headersSummary,
    context.textExcerpt,
    context.htmlTextExcerpt
  ].join("\n").toLowerCase();

  const matchedKeywords = JOURNAL_KEYWORDS.filter((keyword) => combined.includes(keyword));
  const dois = combined.match(/\b10\.\d{4,9}\/[-._;()/:a-z0-9]+\b/gi) || [];
  const articleLinkCount = countMatches(combined, /\b(article|abstract|doi|full text|pdf)\b/g);
  const domain = extractDomain([author, listId, getHeader(context.headers, "sender")].join(" "));
  const academicDomain = ACADEMIC_DOMAINS.some((known) => domain.endsWith(known));

  let score = 0;
  score += Math.min(matchedKeywords.length * 0.08, 0.4);
  score += Math.min(dois.length * 0.08, 0.24);
  score += Math.min(articleLinkCount * 0.02, 0.16);
  score += listId ? 0.12 : 0;
  score += academicDomain ? 0.18 : 0;
  score += /\b(newsletter|marketing|sale|discount|receipt|invoice)\b/i.test(combined) ? -0.15 : 0;

  const confidence = Math.max(0, Math.min(0.98, Number(score.toFixed(2))));
  const journalName = inferJournalName(context);
  const source = deriveSourceKey(context);

  return {
    isJournal: confidence >= 0.45,
    confidence,
    journalName,
    sourceKey: source.sourceKey,
    sourceType: source.sourceType,
    reason: buildReason(matchedKeywords, dois.length, domain)
  };
}

export async function classifyWithOpenAICompatible(context, settings) {
  try {
    const aiResult = await classifyWithOpenAICompatibleClient(context, settings);
    const fallback = classifyWithHeuristics(context);
    const source = deriveSourceKey(context);

    return {
      isJournal: Boolean(aiResult.isJournal),
      confidence: clampConfidence(aiResult.confidence),
      journalName: sanitizeFolderName(aiResult.journalName || fallback.journalName),
      sourceKey: source.sourceKey,
      sourceType: source.sourceType,
      reason: aiResult.reason || "AI 分类"
    };
  } catch (error) {
    console.warn("OpenAI-compatible classifier failed; falling back to heuristics.", error);
    return classifyWithHeuristics(context);
  }
}

export function deriveSourceKey(context) {
  const listId = normalizeSpace(getHeader(context.headers, "list-id")).toLowerCase();
  if (listId) {
    return { sourceKey: `list-id:${listId}`, sourceType: "list-id" };
  }

  const sender = extractEmail(getHeader(context.headers, "sender"));
  if (sender) {
    return { sourceKey: `email:${sender}`, sourceType: "email" };
  }

  const fromHeader = getAllHeaderValues(context.headers, ["from"])[0] || context.header.author || "";
  const fromEmail = extractEmail(fromHeader);
  if (fromEmail) {
    return { sourceKey: `email:${fromEmail}`, sourceType: "email" };
  }

  const domain = extractDomain(fromHeader);
  if (domain) {
    return { sourceKey: `domain:${domain}`, sourceType: "domain" };
  }

  return {
    sourceKey: `heuristic:${normalizeSpace(context.header.author || "unknown").toLowerCase()}`,
    sourceType: "heuristic"
  };
}

function inferJournalName(context) {
  const subject = context.header.subject || "";
  const listId = getHeader(context.headers, "list-id");
  const author = context.header.author || "";

  const subjectPatterns = [
    /(?:table of contents|toc|latest articles|new issue|issue alert|contents alert)\s*[:\-]\s*(.+)$/i,
    /^(.+?)\s+(?:table of contents|toc|latest articles|new issue|issue alert|contents alert)$/i,
    /^(.+?)\s+(?:volume|vol\.)\s+\d+/i
  ];

  for (const pattern of subjectPatterns) {
    const match = subject.match(pattern);
    if (match?.[1]) {
      return sanitizeFolderName(match[1]);
    }
  }

  const listName = listId.match(/^"?([^"<]+)["<]?/i)?.[1];
  if (listName) {
    return sanitizeFolderName(listName.replace(/[._-]+/g, " "));
  }

  const senderName = author.match(/^"?([^"<]+)"?\s*</)?.[1];
  if (senderName) {
    return sanitizeFolderName(senderName);
  }

  const domain = extractDomain(author || listId);
  return sanitizeFolderName(domain || "Unknown Journal");
}

function buildReason(keywords, doiCount, domain) {
  const parts = [];
  if (keywords.length) {
    parts.push(`关键词：${keywords.slice(0, 6).join(", ")}`);
  }
  if (doiCount) {
    parts.push(`检测到 ${doiCount} 个 DOI`);
  }
  if (domain) {
    parts.push(`来源域名：${domain}`);
  }
  return parts.join("；") || "规则启发式匹配";
}

function countMatches(value, pattern) {
  return (value.match(pattern) || []).length;
}

function clampConfidence(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return 0;
  }
  return Math.max(0, Math.min(1, Number(number.toFixed(2))));
}
