import { extractDomain, extractEmail, normalizeSpace, sanitizeFolderName } from "../shared/text.js";
import {
  classifyWithOpenAICompatibleClient,
  reviewLowConfidenceWithOpenAICompatibleClient
} from "./ai.js";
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

export async function classifyMessage(context, settings, options = {}) {
  if (settings.aiProvider === "openai-compatible" && settings.allowRemoteAI) {
    return classifyWithOpenAICompatible(context, settings, options);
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
  const journalName = normalizeJournalNameForContext(context, inferJournalName(context));
  const source = deriveSourceKey(context);
  const sourceGroupKey = deriveSourceGroupKey(context, journalName);
  const academicTags = inferAcademicTags(combined);

  return {
    isJournal: confidence >= 0.45,
    confidence,
    journalName,
    sourceKey: source.sourceKey,
    sourceType: source.sourceType,
    sourceGroupKey,
    reason: buildReason(matchedKeywords, dois.length, domain),
    academicTags,
    importance: inferImportance(confidence, academicTags, combined),
    importanceReason: "根据期刊推送特征、论文线索和用户关键词启发式判断"
  };
}

export async function classifyWithOpenAICompatible(context, settings, options = {}) {
  try {
    const aiResult = await classifyWithOpenAICompatibleClient(context, settings, options);
    const fallback = classifyWithHeuristics(context);
    const source = deriveSourceKey(context);
    const journalName = normalizeJournalNameForContext(context, aiResult.journalName || fallback.journalName);
    let classification = {
      isJournal: Boolean(aiResult.isJournal),
      confidence: clampConfidence(aiResult.confidence),
      journalName,
      sourceKey: source.sourceKey,
      sourceType: source.sourceType,
      sourceGroupKey: deriveSourceGroupKey(context, journalName),
      reason: aiResult.reason || "AI 分类",
      academicTags: normalizeAcademicTags(aiResult.topicTags || aiResult.academicTags || aiResult.tags || fallback.academicTags),
      importance: normalizeImportance(aiResult.importance, aiResult.confidence ?? fallback.confidence),
      importanceReason: aiResult.importanceReason || ""
    };

    classification = recoverAIRejectedJournalClassification(context, classification, fallback);

    if (shouldReviewLowConfidence(classification, settings)) {
      classification = await reviewLowConfidenceClassification(context, classification, settings, options);
    }

    return classification;
  } catch (error) {
    console.warn("OpenAI-compatible classifier failed; falling back to heuristics.", error);
    return classifyWithHeuristics(context);
  }
}

async function reviewLowConfidenceClassification(context, classification, settings, options) {
  try {
    const reviewed = await reviewLowConfidenceWithOpenAICompatibleClient(context, classification, settings, options);
    const journalName = normalizeJournalNameForContext(context, reviewed.journalName || classification.journalName);
    return {
      ...classification,
      isJournal: Boolean(reviewed.isJournal),
      confidence: clampConfidence(reviewed.confidence),
      journalName,
      sourceGroupKey: deriveSourceGroupKey(context, journalName),
      academicTags: normalizeAcademicTags(reviewed.topicTags || reviewed.academicTags || reviewed.tags || classification.academicTags),
      importance: normalizeImportance(reviewed.importance, reviewed.confidence ?? classification.confidence),
      importanceReason: reviewed.importanceReason || classification.importanceReason || "",
      reason: reviewed.reason ? `AI 复核：${reviewed.reason}` : classification.reason
    };
  } catch (error) {
    console.warn("Low-confidence AI review failed; keeping first-pass classification.", error);
    return classification;
  }
}

function shouldReviewLowConfidence(classification, settings) {
  const threshold = Number(settings.classificationThreshold) || 0.62;
  return classification.confidence < threshold
    && classification.confidence >= Math.max(0, threshold - 0.2);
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

export function deriveSourceGroupKey(context, journalName = "") {
  const domain = extractDomain([
    getHeader(context.headers, "sender"),
    getAllHeaderValues(context.headers, ["from"])[0],
    context.header.author || "",
    getHeader(context.headers, "list-id")
  ].join(" "));
  return buildSourceGroupKey(normalizeJournalNameForContext(context, journalName || inferJournalName(context)), domain);
}

export function buildSourceGroupKey(journalName = "", domain = "") {
  const normalizedJournal = normalizeJournalGroupName(journalName);
  const normalizedDomain = normalizeSpace(domain).toLowerCase();
  if (normalizedJournal && normalizedDomain) {
    return `journal-domain:${normalizedJournal}@${normalizedDomain}`;
  }
  if (normalizedJournal) {
    return `journal:${normalizedJournal}`;
  }
  return "";
}

export function normalizeJournalNameForContext(context, journalName = "") {
  const cleaned = sanitizeFolderName(journalName || inferJournalName(context));
  const sourceText = [
    context.header?.subject || "",
    context.header?.author || "",
    getHeader(context.headers || {}, "from"),
    getHeader(context.headers || {}, "sender"),
    getHeader(context.headers || {}, "list-id")
  ].join(" ");
  const domain = extractDomain(sourceText);

  const knownAipJournal = isAipPublishingSource(sourceText, domain)
    ? extractKnownAipJournal(sourceText)
    : "";
  if (knownAipJournal && shouldPreferKnownAipJournal(cleaned)) {
    return knownAipJournal;
  }

  if (isAipPublishingSource(sourceText, domain) && shouldUseAipPublisherFolder(cleaned, sourceText)) {
    return "AIP Publishing";
  }

  return cleaned;
}

export function recoverAIRejectedJournalClassification(context, classification, fallback = classifyWithHeuristics(context)) {
  if (classification.isJournal || !isRecoverableAipJournalContext(context, fallback)) {
    return classification;
  }

  const journalName = normalizeJournalNameForContext(context, fallback.journalName || classification.journalName || "AIP Publishing");
  return {
    ...classification,
    isJournal: true,
    confidence: Math.max(Number(classification.confidence) || 0, Number(fallback.confidence) || 0, 0.68),
    journalName,
    sourceGroupKey: deriveSourceGroupKey(context, journalName),
    reason: `${classification.reason || "AI 判定为忽略"}；本地复核：AIP/Scitation 邮件包含明确期刊论文推送信号`,
    academicTags: fallback.academicTags?.length ? fallback.academicTags : classification.academicTags,
    importance: fallback.importance || classification.importance,
    importanceReason: fallback.importanceReason || classification.importanceReason || "AIP/Scitation 期刊推送本地复核"
  };
}

function normalizeJournalGroupName(value) {
  return normalizeSpace(String(value || ""))
    .toLowerCase()
    .replace(/\b(alert|alerts|table of contents|toc|contents alert|issue alert|new issue|latest articles|current issue)\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function isAipPublishingSource(sourceText, domain) {
  return /aip publishing|scitation/i.test(sourceText)
    || /(^|\.)aip\.org$/i.test(domain)
    || /(^|\.)scitation\.org$/i.test(domain);
}

function isRecoverableAipJournalContext(context, fallback) {
  const sourceText = [
    context.header?.subject || "",
    context.header?.author || "",
    context.headersSummary || "",
    context.textExcerpt || "",
    context.htmlTextExcerpt || "",
    getHeader(context.headers || {}, "from"),
    getHeader(context.headers || {}, "sender"),
    getHeader(context.headers || {}, "list-id")
  ].join("\n");
  const domain = extractDomain(sourceText);
  if (!isAipPublishingSource(sourceText, domain)) {
    return false;
  }

  const hasArticleSignal = /\b(table of contents|latest articles|new articles|articles in press|research article|review article|doi|abstract|full text|available online|scitation)\b/i.test(sourceText)
    || /\b10\.\d{4,9}\/[-._;()/:a-z0-9]+\b/i.test(sourceText);
  const hasStrongNonJournalSignal = /\b(editorial acknowledgment|submission status|review invitation|invoice|receipt|webinar|conference|job alert|account notice|password)\b/i.test(sourceText);
  if (hasStrongNonJournalSignal && !/\b10\.\d{4,9}\//i.test(sourceText)) {
    return false;
  }
  return Boolean(fallback?.isJournal) || (Number(fallback?.confidence) || 0) >= 0.35 || hasArticleSignal;
}

function shouldUseAipPublisherFolder(journalName, sourceText) {
  const normalized = normalizeSpace(journalName).toLowerCase();
  if (!normalized || normalized === "unknown journal") {
    return true;
  }
  if (/aip publishing|scitation|topic alert|newsletter|email alert|alerts?|research update/i.test(journalName)) {
    return true;
  }
  if (isLikelyAipTopicName(normalized) && !containsKnownAipJournal(sourceText)) {
    return true;
  }
  return false;
}

function shouldPreferKnownAipJournal(journalName) {
  return !journalName
    || /aip publishing|scitation|topic alert|newsletter|email alert|alerts?|research update/i.test(journalName)
    || isLikelyAipTopicName(normalizeSpace(journalName).toLowerCase());
}

function isLikelyAipTopicName(value) {
  return /^(physics|applied physics|chemical physics|materials|materials science|optics|photonics|energy|plasma|fluid|fluids|acoustics|quantum|biophysics|engineering|mathematics|computational physics|soft matter|nanotechnology|semiconductors|magnetism|medical physics)$/i.test(value);
}

function containsKnownAipJournal(value) {
  return Boolean(extractKnownAipJournal(value));
}

function extractKnownAipJournal(value) {
  const journals = [
    "Applied Physics Letters",
    "Journal of Applied Physics",
    "Journal of Chemical Physics",
    "Physics of Fluids",
    "Physics of Plasmas",
    "APL Materials",
    "APL Photonics",
    "Chaos",
    "Biomicrofluidics",
    "Review of Scientific Instruments",
    "Journal of Renewable and Sustainable Energy",
    "Low Temperature Physics",
    "Medical Physics",
    "Journal of Laser Applications"
  ];
  const text = String(value || "");
  return journals.find((journal) => new RegExp(`\\b${escapeRegExp(journal)}\\b`, "i").test(text)) || "";
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

function inferAcademicTags(combined) {
  const tags = [];
  addTagIf(tags, "期刊目录", /\b(table of contents|toc|contents alert|issue alert|new issue|current issue|volume|issue)\b/i.test(combined));
  addTagIf(tags, "在线优先", /\b(articles in press|online first|early view|advance articles|available online)\b/i.test(combined));
  addTagIf(tags, "综述", /\b(review|survey)\b/i.test(combined));
  addTagIf(tags, "数据集", /\b(dataset|data set|corpus|database)\b/i.test(combined));
  addTagIf(tags, "基准", /\bbenchmark|leaderboard|evaluation\b/i.test(combined));
  addTagIf(tags, "方法", /\b(method|framework|algorithm|model|approach)\b/i.test(combined));
  addTagIf(tags, "应用", /\b(application|clinical|case study|real-world)\b/i.test(combined));
  addTagIf(tags, "预印本", /\b(arxiv|biorxiv|medrxiv|preprint)\b/i.test(combined));
  addTagIf(tags, "人工智能", /\b(ai|artificial intelligence|machine learning|deep learning|neural|transformer|llm|large language model)\b/i.test(combined));
  addTagIf(tags, "NLP", /\b(nlp|natural language processing|language model)\b/i.test(combined));
  addTagIf(tags, "知识图谱", /\bknowledge graph\b/i.test(combined));
  addTagIf(tags, "生物医学", /\b(biomedical|clinical|medicine|medical|pubmed|genomic|protein)\b/i.test(combined));
  addTagIf(tags, "数值计算", /\b(navier|stokes|finite element|simulation|computational|numerical)\b/i.test(combined));
  return tags.slice(0, 5);
}

function addTagIf(tags, tag, condition) {
  if (condition && !tags.includes(tag)) {
    tags.push(tag);
  }
}

function normalizeAcademicTags(value) {
  const raw = Array.isArray(value) ? value : String(value || "").split(/[,;，；]/);
  return [...new Set(raw
    .map((item) => normalizeSpace(item).replace(/^学术[:：]\s*/i, ""))
    .filter((item) => item && item.length <= 32)
    .slice(0, 5))];
}

function normalizeImportance(value, confidence = 0) {
  const normalized = String(value || "").trim().toLowerCase();
  if (["high", "medium", "low"].includes(normalized)) {
    return normalized;
  }
  const score = Number(confidence) || 0;
  if (score >= 0.82) {
    return "high";
  }
  if (score >= 0.6) {
    return "medium";
  }
  return "low";
}

function inferImportance(confidence, academicTags, combined) {
  if (/\b(important|featured|editor'?s choice|highly cited|breakthrough|review|benchmark|dataset)\b/i.test(combined)) {
    return "high";
  }
  if ((academicTags || []).some((tag) => ["综述", "数据集", "基准", "人工智能", "NLP", "知识图谱", "生物医学"].includes(tag))) {
    return confidence >= 0.55 ? "high" : "medium";
  }
  return normalizeImportance("", confidence);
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
