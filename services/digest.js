import { getState, rememberGeneratedDigest, updateStats } from "../shared/storage.js";
import { escapeHtml, htmlToText, normalizeSpace, stableHash, truncate, ymd } from "../shared/text.js";
import {
  createSummarizer,
  extractPapersWithOpenAICompatibleClient,
  generateDigestGlossaryWithOpenAICompatibleClient,
  MockSummarizer,
  PaperEnricher,
  summarizeDigestOverviewWithOpenAICompatibleClient
} from "./ai.js";
import { classifyWithHeuristics, deriveSourceKey } from "./classifier.js";
import { ensureDigestFolder, listJournalFolders } from "./folders.js";
import { collectMessageList } from "./messageLists.js";
import { buildMessageContext } from "./messageContent.js";
import { InterestRanker, scorePaper } from "./interestRanker.js";

const DOI_PATTERN = /\b10\.\d{4,9}\/[-._;()/:a-z0-9]+\b/gi;
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"')]+/gi;
const EVENT_PATTERN = /(webinar|conference|seminar|workshop|call for papers|cfp|symposium|registration|register now|submit your abstract|abstract deadline|submission deadline|讲座|会议|研讨会|征稿|截稿|注册)/i;
const EVENT_EXCLUSION_PATTERN = /\b(journal alert|issue alert|contents alert|table of contents|latest articles|new articles|articles in press|available online|research article|review article)\b/i;

export async function runDailyDigest(settings, targetDate = getYesterday(), onProgress = null) {
  const state = await getState();
  const periodDays = Math.max(1, Math.min(Number(settings.digestPeriodDays) || 1, 30));
  const range = periodRange(targetDate, periodDays);
  const dateKey = rangeDateKey(range, periodDays);
  await reportDigestProgress(onProgress, {
    phase: "prepare",
    dateKey,
    periodDays,
    processed: 0,
    total: 0
  });
  if (state.generatedDigests[dateKey]) {
    return {
      status: "already-generated",
      dateKey,
      targetFolderId: state.generatedDigests[dateKey].targetFolderId || ""
    };
  }

  const journalRoots = await listJournalFolders(settings);
  const digestFolder = await ensureDigestFolder(settings);
  const messages = [];

  for (let index = 0; index < journalRoots.length; index++) {
    if (await isDigestCancelled(onProgress)) {
      return { status: "cancelled", cancelled: true, dateKey };
    }
    const root = journalRoots[index];
    await reportDigestProgress(onProgress, {
      phase: "collect",
      dateKey,
      processed: index,
      total: journalRoots.length
    });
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
  let processedMessages = 0;
  let summarizedPapers = 0;

  for (const message of uniqueMessages) {
    if (await isDigestCancelled(onProgress)) {
      return { status: "cancelled", cancelled: true, dateKey, messageCount: uniqueMessages.length, paperCount: papersByKey.size };
    }
    processedMessages += 1;
    await reportDigestProgress(onProgress, {
      phase: "extract",
      dateKey,
      processed: processedMessages,
      total: uniqueMessages.length,
      paperCount: papersByKey.size
    });

    if (message.folder?.id === digestFolder.id) {
      continue;
    }

    const context = await buildMessageContext(message, settings);
    const source = deriveSourceKey(context);
    if (state.digestExclusions[source.sourceKey]) {
      continue;
    }

    const journal = inferJournalForDigest(context);
    journalSet.add(journal);

    const parsedPapers = await extractPapersFromMessage(context, journal, settings);
    for (const paper of parsedPapers) {
      if (await isDigestCancelled(onProgress)) {
        return { status: "cancelled", cancelled: true, dateKey, messageCount: uniqueMessages.length, paperCount: papersByKey.size };
      }
      const enriched = await enricher.enrich(paper, settings);
      enriched.relevanceScore = scorePaper(enriched, settings);
      await reportDigestProgress(onProgress, {
        phase: "summarize",
        dateKey,
        processed: summarizedPapers,
        total: Math.max(summarizedPapers + parsedPapers.length, papersByKey.size + parsedPapers.length),
        paperCount: papersByKey.size
      });
      enriched.summary = await summarizePaperSafely(summarizer, enriched, settings);
      summarizedPapers += 1;
      papersByKey.set(paperIdentity(enriched), enriched);
    }

    const event = extractEventFromMessage(context, journal, parsedPapers.length);
    if (event) {
      events.push(event);
    }
  }

  const papers = await ranker.rank([...papersByKey.values()], settings);
  if (!papers.length && !settings.generateEmptyDigest) {
    await updateStats({ lastError: "", digestGenerated: state.stats.digestGenerated });
    return { status: "skipped-empty", dateKey, messageCount: uniqueMessages.length };
  }

  await reportDigestProgress(onProgress, {
    phase: "overview",
    dateKey,
    processed: papers.length,
    total: papers.length,
    paperCount: papers.length
  });
  const overview = await buildDigestOverview({
    papers,
    dateKey,
    periodDays,
    messageCount: uniqueMessages.length,
    journalCount: journalSet.size,
    settings
  });
  await reportDigestProgress(onProgress, {
    phase: "glossary",
    dateKey,
    processed: papers.length,
    total: papers.length,
    paperCount: papers.length
  });
  const glossary = await buildDigestGlossary({
    papers,
    overview,
    settings
  });

  const html = renderDigestHtml({
    dateKey,
    range,
    periodDays,
    messageCount: uniqueMessages.length,
    journalCount: journalSet.size,
    overview,
    glossary,
    papers,
    events
  });
  const subject = `学术论文简报 ${dateKey}`;
  const messageId = `<academic-digest-${dateKey}-${stableHash(subject)}@academic-journal-assistant.local>`;
  const eml = buildEml({ subject, messageId, html });

  if (await isDigestCancelled(onProgress)) {
    return { status: "cancelled", cancelled: true, dateKey, messageCount: uniqueMessages.length, paperCount: papers.length };
  }
  await reportDigestProgress(onProgress, {
    phase: "import",
    dateKey,
    processed: papers.length,
    total: papers.length,
    paperCount: papers.length
  });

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

async function reportDigestProgress(onProgress, progress) {
  if (!onProgress) {
    return null;
  }
  return onProgress(progress);
}

async function isDigestCancelled(onProgress) {
  if (!onProgress) {
    return false;
  }
  const result = await onProgress({ checkCancel: true });
  return Boolean(result?.cancelled);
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

async function extractPapersFromMessage(context, journal, settings) {
  if (shouldUseAIPaperExtraction(settings)) {
    try {
      const result = await extractPapersWithOpenAICompatibleClient(context, journal, settings);
      const papers = normalizeAIPapers(result?.papers || [], context, journal);
      if (papers.length) {
        return papers;
      }
    } catch (error) {
      console.warn("AI paper extraction failed; falling back to local parser.", {
        subject: context.header.subject,
        journal,
        error
      });
    }
  }
  return parsePapersFromMessageLocally(context, journal);
}

function shouldUseAIPaperExtraction(settings) {
  return settings.aiProvider === "openai-compatible"
    && settings.allowRemoteAI
    && settings.allowBodySnippetForAI;
}

function normalizeAIPapers(items, context, journal) {
  const source = buildSourceMetadata(context);
  const result = [];
  for (const item of items || []) {
    const title = cleanupDigestTitle(item.title || "");
    if (!isLikelyPaperTitle(title, context)) {
      continue;
    }
    result.push({
      title,
      authors: normalizeSpace(item.authors || ""),
      journal: normalizeSpace(item.journal || journal),
      date: context.header.date || "",
      doi: normalizeDoi(item.doi || ""),
      url: normalizePaperUrl(item.url || ""),
      abstract: normalizeSpace(item.abstract || ""),
      ...source
    });
  }
  return dedupeBy(result, paperIdentity);
}

function parsePapersFromMessageLocally(context, journal) {
  const text = context.text || htmlToText(context.html);
  const lines = text.split(/\n+/).map(normalizeSpace).filter((line) => line.length > 8);
  const dois = Array.from(new Set(text.match(DOI_PATTERN) || []));
  const urls = Array.from(new Set(text.match(URL_PATTERN) || []));
  const papers = [];
  const source = buildSourceMetadata(context);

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
      ...source
    });
  }

  if (!papers.length && classifyWithHeuristics(context).confidence >= 0.45) {
    const candidateTitles = findTitleCandidates(lines);
    for (const title of candidateTitles.slice(0, 8)) {
      if (!isLikelyPaperTitle(title, context)) {
        continue;
      }
      papers.push({
        title,
        authors: "",
        journal,
        date: context.header.date || "",
        doi: "",
        url: urls[0] || "",
        abstract: truncate(context.textExcerpt, 360),
        ...source
      });
    }
  }

  if (!papers.length && classifyWithHeuristics(context).confidence >= 0.45) {
    const title = cleanupDigestTitle(context.header.subject || "");
    if (isLikelyPaperTitle(title, context)) {
      papers.push({
        title,
        authors: "",
        journal,
        date: context.header.date || "",
        doi: "",
        url: urls[0] || "",
        abstract: truncate(context.textExcerpt, 360),
        ...source
      });
    }
  }

  return papers;
}

async function summarizePaperSafely(summarizer, paper, settings) {
  try {
    return await summarizer.summarizePaper(paper, settings);
  } catch (error) {
    console.warn("AI paper summarization failed; using local summary.", {
      title: paper.title,
      error
    });
    return new MockSummarizer().summarizePaper(paper, settings);
  }
}

async function buildDigestOverview({ papers, dateKey, periodDays, messageCount, journalCount, settings }) {
  if (settings.aiProvider === "openai-compatible" && settings.allowRemoteAI) {
    try {
      const result = await summarizeDigestOverviewWithOpenAICompatibleClient({
        papers,
        dateKey,
        periodDays,
        messageCount,
        journalCount
      }, settings);
      return normalizeDigestOverview(result, papers, messageCount, journalCount);
    } catch (error) {
      console.warn("AI digest overview failed; using local overview.", error);
    }
  }
  return buildLocalDigestOverview(papers, messageCount, journalCount);
}

function normalizeDigestOverview(result, papers, messageCount, journalCount) {
  const fallback = buildLocalDigestOverview(papers, messageCount, journalCount);
  return {
    summary: normalizeSpace(result?.summary || fallback.summary),
    themes: Array.isArray(result?.themes) && result.themes.length
      ? result.themes.map((item) => normalizeSpace(item)).filter(Boolean).slice(0, 6)
      : fallback.themes,
    highlights: Array.isArray(result?.highlights) && result.highlights.length
      ? result.highlights.map((item) => normalizeSpace(item)).filter(Boolean).slice(0, 5)
      : fallback.highlights
  };
}

function buildLocalDigestOverview(papers, messageCount, journalCount) {
  const highlighted = papers.filter(isHighlightedPaper);
  const topPapers = highlighted.length ? highlighted : papers.slice(0, 5);
  const themes = inferDigestThemes(papers);
  const summary = papers.length
    ? `本期共整理 ${journalCount} 个期刊来源、${messageCount} 封推送邮件，识别出 ${papers.length} 个论文条目，其中 ${highlighted.length} 个条目与当前兴趣画像或重要关键词匹配度较高。主要方向包括${themes.slice(0, 3).join("、") || "若干交叉研究主题"}。`
    : `本期共检查 ${messageCount} 封推送邮件，暂未识别到可纳入简报的论文条目。`;
  return {
    summary,
    themes,
    highlights: topPapers.slice(0, 5).map((paper) => `${paper.title}（${paper.journal || "未知期刊"}，相关度 ${paper.relevanceScore ?? 0}）`)
  };
}

function inferDigestThemes(papers) {
  const candidates = [
    ["数值计算与仿真", /navier|stokes|finite|simulation|numerical|computational|solver|mesh|time[- ]step/i],
    ["人工智能与机器学习", /machine learning|deep learning|neural|transformer|language model|llm|agent|recommendation/i],
    ["生物医学与健康", /biomedical|clinical|medical|disease|patient|protein|genomic|cell/i],
    ["数据集与基准", /dataset|benchmark|corpus|evaluation|leaderboard/i],
    ["综述与方法", /review|survey|method|framework|approach|algorithm/i],
    ["能源与材料", /energy|battery|material|catalyst|thermal|heat|mass transfer/i]
  ];
  const haystack = papers.map((paper) => `${paper.title} ${paper.abstract} ${paper.summary}`).join("\n");
  const themes = candidates
    .filter(([, pattern]) => pattern.test(haystack))
    .map(([label]) => label);
  return themes.length ? themes.slice(0, 6) : ["重点论文更新", "跨学科研究动态"];
}

async function buildDigestGlossary({ papers, overview, settings }) {
  if (!papers.length) {
    return [];
  }
  if (settings.aiProvider === "openai-compatible" && settings.allowRemoteAI) {
    try {
      const result = await generateDigestGlossaryWithOpenAICompatibleClient({
        papers,
        overview
      }, settings);
      const terms = normalizeGlossaryTerms(result?.terms || []);
      if (terms.length) {
        return terms;
      }
    } catch (error) {
      console.warn("AI digest glossary failed; using local glossary.", error);
    }
  }
  return buildLocalGlossary(papers, overview);
}

function normalizeGlossaryTerms(items) {
  const seen = new Set();
  const terms = [];
  for (const item of items || []) {
    const term = normalizeSpace(item.term || "");
    if (!isUsefulGlossaryTerm(term) || seen.has(term.toLowerCase())) {
      continue;
    }
    seen.add(term.toLowerCase());
    terms.push({
      term,
      explanation: normalizeSpace(item.explanation || "该术语出现在本期论文题目或摘要中，建议结合论文上下文理解。"),
      relevance: normalizeSpace(item.relevance || "有助于快速把握本期研究主题。")
    });
  }
  return terms.slice(0, 15);
}

function buildLocalGlossary(papers, overview) {
  const text = [
    overview?.summary || "",
    ...(overview?.highlights || []),
    ...papers.flatMap((paper) => [paper.title, paper.summary, paper.abstract])
  ].join("\n");
  const candidates = [
    ["Navier-Stokes equations", /navier[- ]stokes/i, "描述流体运动的基础方程，常用于不可压缩流、湍流和数值模拟研究。"],
    ["implicit-explicit time integration", /implicit[- ]explicit|imex/i, "一种把刚性项和非刚性项分别用隐式/显式方式处理的时间积分策略。"],
    ["large language model", /\bllm\b|large language model/i, "大规模语言模型，用于自然语言理解、生成和推理任务。"],
    ["benchmark", /benchmark/i, "用于比较算法或模型表现的标准任务、数据集或评测流程。"],
    ["dataset", /dataset|corpus/i, "支撑训练、评测或实证分析的数据集合。"],
    ["knowledge graph", /knowledge graph/i, "用节点和关系表示实体及其语义关联的结构化知识表示方法。"],
    ["heat and mass transfer", /heat and mass transfer/i, "研究热量与物质传递过程的交叉领域，常见于能源、材料和流体系统。"]
  ];
  const terms = candidates
    .filter(([, pattern]) => pattern.test(text))
    .map(([term, , explanation]) => ({
      term,
      explanation,
      relevance: "该术语与本期论文主题或你的兴趣画像相关，适合作为快速理解论文方向的入口。"
    }));
  return normalizeGlossaryTerms(terms);
}

function isUsefulGlossaryTerm(term) {
  if (term.length < 3 || term.length > 80) {
    return false;
  }
  return !/^(article|research|paper|method|model|framework|study|analysis|approach)$/i.test(term);
}

function renderDigestHtml({ dateKey, range, periodDays, messageCount, journalCount, overview, glossary, papers, events }) {
  const relevant = papers.filter(isHighlightedPaper);
  const byDate = groupPapersByDateAndJournal(papers);
  const renderContext = { linkedTerms: new Set() };

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { background: #f5f7fb; color: #202124; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; line-height: 1.55; margin: 0; padding: 0; }
    .page { margin: 0 auto; max-width: 980px; padding: 24px; }
    .hero { background: #ffffff; border: 1px solid #d8dee4; border-radius: 8px; padding: 20px 22px; }
    h1 { font-size: 25px; margin: 0 0 8px; }
    h2 { font-size: 20px; margin: 28px 0 12px; }
    h3 { font-size: 17px; margin: 22px 0 10px; }
    h4 { font-size: 15px; margin: 0 0 8px; }
    .meta { color: #5f6368; font-size: 13px; }
    .stats { display: table; border-collapse: separate; border-spacing: 8px; margin: 14px -8px 4px; width: 100%; }
    .stat { background: #f7f9fc; border: 1px solid #d8dee4; border-radius: 6px; display: table-cell; padding: 10px 12px; min-width: 110px; }
    .label { color: #5f6368; font-size: 12px; }
    .value { font-size: 22px; font-weight: 700; }
    .overview, .toc, .day, .journal, .paper, details.more { background: #ffffff; border: 1px solid #d8dee4; border-radius: 8px; }
    .overview { margin-top: 18px; padding: 16px; }
    .overview p { margin: 0 0 12px; }
    .chips { margin: 8px 0 4px; }
    .chip { background: #eef2f7; border-radius: 999px; color: #3c4043; display: inline-block; font-size: 12px; margin: 0 6px 6px 0; padding: 4px 9px; }
    .overview ul { margin: 8px 0 0; padding-left: 20px; }
    .term-link { color: #174ea6; font-weight: 600; text-decoration: none; border-bottom: 1px dotted #174ea6; }
    .glossary { background: #ffffff; border: 1px solid #d8dee4; border-radius: 8px; margin-top: 18px; padding: 16px; }
    .glossary-grid { display: grid; gap: 10px; }
    .term-card { border: 1px solid #edf1f5; border-radius: 8px; padding: 12px; }
    .term-card h3 { margin-top: 0; }
    .term-links a { margin-right: 12px; }
    .toc { margin-top: 14px; padding: 14px 16px; }
    .toc a { margin-right: 12px; white-space: nowrap; }
    .day { margin-top: 18px; padding: 16px; }
    .day-header { align-items: baseline; border-bottom: 1px solid #edf1f5; display: flex; justify-content: space-between; padding-bottom: 10px; }
    .journal { background: #fbfcfe; margin-top: 14px; padding: 14px; }
    .highlight-list { display: grid; gap: 10px; }
    .paper { padding: 12px 13px; }
    .paper.important { border-left: 4px solid #0b57d0; }
    .paper-title { color: #111827; display: block; font-size: 16px; font-weight: 700; text-decoration: none; }
    .paper-title:hover { text-decoration: underline; }
    .minor-title { color: #202124; font-weight: 600; text-decoration: none; }
    .badges { margin: 7px 0; }
    .badge { background: #e8f0fe; border-radius: 999px; color: #174ea6; display: inline-block; font-size: 12px; margin: 0 5px 5px 0; padding: 3px 8px; }
    .badge.soft { background: #eef2f7; color: #3c4043; }
    .summary { background: #f6f8fa; border-radius: 6px; margin-top: 8px; padding: 8px 10px; }
    .links { margin-top: 8px; }
    .links a { color: #0b57d0; margin-right: 12px; }
    details.more { margin-top: 10px; padding: 9px 12px; }
    details.more summary { cursor: pointer; font-weight: 700; }
    .minor-list { margin: 10px 0 0; padding-left: 18px; }
    .minor-list li { margin: 8px 0; }
    .empty { background: #ffffff; border: 1px solid #d8dee4; border-radius: 8px; color: #5f6368; padding: 14px; }
    a { color: #0b57d0; }
  </style>
</head>
<body>
  <div class="page">
    <section class="hero">
      <h1>学术论文简报：${escapeHtml(dateKey)}</h1>
      <p class="meta">覆盖时间：${escapeHtml(ymd(range.start))} 至 ${escapeHtml(ymd(range.end))}，共 ${periodDays} 天</p>
      <div class="stats">
        <div class="stat"><div class="label">期刊数</div><div class="value">${journalCount}</div></div>
        <div class="stat"><div class="label">邮件数</div><div class="value">${messageCount}</div></div>
        <div class="stat"><div class="label">论文条目</div><div class="value">${papers.length}</div></div>
        <div class="stat"><div class="label">重点条目</div><div class="value">${relevant.length}</div></div>
      </div>
      ${renderDateToc(byDate)}
    </section>
    ${renderOverview(overview, glossary, renderContext)}
    ${renderGlossaryPreview(glossary)}
    ${renderDateGroups(byDate, glossary, renderContext)}
    ${renderEvents(events)}
    ${renderGlossary(glossary)}
  </div>
</body>
</html>`;
}

function renderOverview(overview, glossary, renderContext) {
  return `<section class="overview">
    <h2>本期概览</h2>
    <p>${linkGlossaryTerms(overview.summary || "", glossary, renderContext)}</p>
    ${overview.themes?.length ? `<div class="chips">${overview.themes.map((theme) => `<span class="chip">${escapeHtml(theme)}</span>`).join("")}</div>` : ""}
    ${overview.highlights?.length ? `<ul>${overview.highlights.map((item) => `<li>${linkGlossaryTerms(item, glossary, renderContext)}</li>`).join("")}</ul>` : ""}
  </section>`;
}

function renderGlossaryPreview(glossary) {
  if (!glossary.length) {
    return "";
  }
  return `<section class="overview">
    <h2>术语速览</h2>
    <div class="chips">
      ${glossary.map((item) => `<a class="chip" href="#term-${escapeHtml(termAnchor(item.term))}">${escapeHtml(item.term)}</a>`).join("")}
    </div>
  </section>`;
}

function renderDateToc(dateGroups) {
  if (!dateGroups.length) {
    return "";
  }
  return `<div class="toc">
    <strong>日期索引</strong>
    <div>${dateGroups.map((group) => `<a href="#day-${escapeHtml(group.anchor)}">${escapeHtml(group.dateKey)}</a>`).join("")}</div>
  </div>`;
}

function renderDateGroups(dateGroups, glossary, renderContext) {
  if (!dateGroups.length) {
    return `<div class="empty">没有识别到论文条目。</div>`;
  }
  return dateGroups.map((dateGroup) => `<section class="day" id="day-${escapeHtml(dateGroup.anchor)}">
    <div class="day-header">
      <h2>${escapeHtml(dateGroup.dateKey)}</h2>
      <span class="meta">${dateGroup.paperCount} 篇论文 · ${dateGroup.journals.length} 个期刊</span>
    </div>
    ${dateGroup.journals.map((group) => renderJournalSection(group, glossary, renderContext)).join("")}
  </section>`).join("");
}

function renderJournalSection(group, glossary, renderContext) {
  const highlighted = group.papers.filter(isHighlightedPaper);
  const primary = highlighted.length ? highlighted : group.papers.slice(0, Math.min(2, group.papers.length));
  const primaryKeys = new Set(primary.map(paperIdentity));
  const hidden = group.papers.filter((paper) => !primaryKeys.has(paperIdentity(paper)));

  return `<section class="journal">
    <h3>${escapeHtml(group.journal)}</h3>
    <div class="highlight-list">${primary.map((paper) => renderPaper(paper, true, glossary, renderContext)).join("")}</div>
    ${renderHiddenPapers(hidden, glossary, renderContext)}
  </section>`;
}

function renderHiddenPapers(papers, glossary, renderContext) {
  if (!papers.length) {
    return "";
  }
  return `<details class="more">
    <summary>其余 ${papers.length} 篇论文</summary>
    <ul class="minor-list">
      ${papers.map((paper) => renderMinorPaper(paper, glossary, renderContext)).join("")}
    </ul>
  </details>`;
}

function renderEvents(events) {
  if (!events.length) {
    return `<h2>会议、讲座与征稿</h2><p class="empty">该时间段未识别到会议、讲座或征稿信息。</p>`;
  }
  return `<h2>会议、讲座与征稿</h2>${events.map((event) => `
    <div class="paper">
      <strong>${escapeHtml(event.subject)}</strong>
      <div class="meta">来源：${escapeHtml(event.journal)}${event.date ? ` · 日期：${escapeHtml(ymd(event.date))}` : ""}</div>
      <p>摘要：${escapeHtml(event.excerpt)}</p>
    </div>`).join("")}`;
}

function renderPaper(paper, important = false, glossary = [], renderContext = { linkedTerms: new Set() }) {
  return `<article class="paper ${important ? "important" : ""}">
    ${renderPaperTitle(paper, "paper-title")}
    <div class="badges">${renderBadges(paper)}</div>
    <div class="meta">${escapeHtml(paper.authors || "作者未识别")} · ${escapeHtml(paper.journal || "")} · ${escapeHtml(formatPaperDate(paper.date))}</div>
    ${paper.abstract ? `<p>${linkGlossaryTerms(truncate(paper.abstract, 420), glossary, renderContext)}</p>` : ""}
    <div class="summary">${linkGlossaryTerms(paper.summary || "", glossary, renderContext)}</div>
    ${renderPaperLinks(paper)}
  </article>`;
}

function renderMinorPaper(paper, glossary = [], renderContext = { linkedTerms: new Set() }) {
  return `<li>
    ${renderPaperTitle(paper, "minor-title")}
    <div class="meta">${escapeHtml(formatPaperDate(paper.date))} · relevance ${escapeHtml(String(paper.relevanceScore ?? 0))}</div>
    ${paper.summary ? `<div>${linkGlossaryTerms(paper.summary, glossary, renderContext)}</div>` : ""}
    ${renderPaperLinks(paper)}
  </li>`;
}

function renderPaperTitle(paper, className) {
  if (paper.url) {
    return `<a class="${className}" href="${escapeHtml(paper.url)}">${escapeHtml(paper.title)}</a>`;
  }
  return `<span class="${className}">${escapeHtml(paper.title)}</span>`;
}

function renderBadges(paper) {
  const badges = [];
  badges.push(`<span class="badge">相关度 ${escapeHtml(String(paper.relevanceScore ?? 0))}</span>`);
  if (paper.relevant) {
    badges.push(`<span class="badge">重点</span>`);
  }
  if (paper.doi) {
    badges.push(`<span class="badge soft">DOI</span>`);
  }
  if (/review|survey/i.test(`${paper.title} ${paper.abstract}`)) {
    badges.push(`<span class="badge soft">Review</span>`);
  }
  if (/benchmark|dataset/i.test(`${paper.title} ${paper.abstract}`)) {
    badges.push(`<span class="badge soft">Dataset/Benchmark</span>`);
  }
  return badges.join("");
}

function renderPaperLinks(paper) {
  const links = [];
  if (paper.url) {
    links.push(`<a href="${escapeHtml(paper.url)}">打开论文链接</a>`);
  }
  if (paper.doi) {
    links.push(`<a href="https://doi.org/${escapeHtml(encodeURI(paper.doi))}">打开 DOI</a>`);
  }
  const sourceUrl = buildSourceMessageUrl(paper);
  if (sourceUrl) {
    links.push(`<a href="${escapeHtml(sourceUrl)}">查看推送邮件</a>`);
  } else if (paper.sourceSubject) {
    links.push(`<span class="meta">来源：${escapeHtml(truncate(paper.sourceSubject, 80))}</span>`);
  }
  return links.length ? `<div class="links">${links.join("")}</div>` : "";
}

function renderGlossary(glossary) {
  if (!glossary.length) {
    return "";
  }
  return `<section class="glossary">
    <h2>术语解释</h2>
    <div class="glossary-grid">
      ${glossary.map(renderGlossaryTerm).join("")}
    </div>
  </section>`;
}

function renderGlossaryTerm(item) {
  const query = encodeURIComponent(item.term);
  return `<article class="term-card" id="term-${escapeHtml(termAnchor(item.term))}">
    <h3>${escapeHtml(item.term)}</h3>
    <p>${escapeHtml(item.explanation)}</p>
    <p class="meta">${escapeHtml(item.relevance)}</p>
    <div class="term-links">
      <a href="https://en.wikipedia.org/wiki/Special:Search?search=${query}">Wikipedia 搜索</a>
      <a href="https://scholar.google.com/scholar?q=${query}">Google Scholar</a>
      <a href="https://www.semanticscholar.org/search?q=${query}">Semantic Scholar</a>
    </div>
  </article>`;
}

function linkGlossaryTerms(text, glossary, renderContext) {
  const value = String(text || "");
  if (!value || !glossary.length) {
    return escapeHtml(value);
  }

  const terms = glossary
    .map((item) => item.term)
    .filter((term) => term && !renderContext.linkedTerms.has(term.toLowerCase()))
    .sort((a, b) => b.length - a.length);
  if (!terms.length) {
    return escapeHtml(value);
  }

  const lowerValue = value.toLowerCase();
  let match = null;
  for (const term of terms) {
    const index = lowerValue.indexOf(term.toLowerCase());
    if (index === -1) {
      continue;
    }
    if (!match || index < match.index || (index === match.index && term.length > match.term.length)) {
      match = { term, index };
    }
  }

  if (!match) {
    return escapeHtml(value);
  }

  const before = value.slice(0, match.index);
  const matched = value.slice(match.index, match.index + match.term.length);
  const after = value.slice(match.index + match.term.length);
  renderContext.linkedTerms.add(match.term.toLowerCase());
  return [
    escapeHtml(before),
    `<a class="term-link" href="#term-${escapeHtml(termAnchor(match.term))}">${escapeHtml(matched)}</a>`,
    linkGlossaryTerms(after, glossary, renderContext)
  ].join("");
}

function termAnchor(term) {
  return stableHash(normalizeSpace(term).toLowerCase());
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

function buildSourceMetadata(context) {
  return {
    sourceMessageId: context.header.id,
    headerMessageId: context.header.headerMessageId || context.headers["message-id"]?.[0] || "",
    sourceSubject: context.header.subject || "",
    sourceAuthor: context.header.author || ""
  };
}

function extractEventFromMessage(context, journal, paperCount) {
  const subject = context.header.subject || "";
  const text = normalizeSpace(`${subject}\n${context.textExcerpt || ""}`);
  if (!EVENT_PATTERN.test(text)) {
    return null;
  }
  const strongEvent = EVENT_PATTERN.test(text);
  if (paperCount > 0 && !strongEvent) {
    return null;
  }
  if (paperCount > 0 && EVENT_EXCLUSION_PATTERN.test(text) && !/(call for papers|cfp|conference|webinar|seminar|workshop|symposium|征稿|会议|讲座|研讨会)/i.test(text)) {
    return null;
  }
  return {
    subject: cleanupEventSubject(subject),
    journal,
    date: context.header.date ? new Date(context.header.date) : null,
    excerpt: cleanupEventExcerpt(context.textExcerpt)
  };
}

function cleanupEventSubject(subject) {
  return normalizeSpace(subject || "活动通知");
}

function cleanupEventExcerpt(value) {
  return truncate(normalizeSpace(value || ""), 260);
}

function groupPapersByDateAndJournal(papers) {
  const byDate = groupBy(papers, (paper) => formatPaperDate(paper.date));
  return [...byDate.entries()]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([dateKey, datePapers]) => {
      const byJournal = groupBy(datePapers, (paper) => paper.journal || "Unknown Journal");
      const journals = [...byJournal.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([journal, journalPapers]) => ({
          journal,
          papers: journalPapers.sort(comparePapersForDigest)
        }));
      return {
        dateKey,
        anchor: stableHash(dateKey),
        paperCount: datePapers.length,
        journals
      };
    });
}

function comparePapersForDigest(a, b) {
  if (isHighlightedPaper(a) !== isHighlightedPaper(b)) {
    return isHighlightedPaper(a) ? -1 : 1;
  }
  return (Number(b.relevanceScore) || 0) - (Number(a.relevanceScore) || 0);
}

function isHighlightedPaper(paper) {
  return Boolean(paper.relevant)
    || (Number(paper.relevanceScore) || 0) >= 0.35
    || /\b(review|survey|benchmark|dataset|breakthrough|editor'?s choice|featured)\b/i.test(`${paper.title} ${paper.abstract}`);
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

function findTitleCandidates(lines) {
  const rejected = /^(abstract|doi|http|view article|full text|pdf|unsubscribe|manage alerts|table of contents|volume|issue|articles in press|latest articles)$/i;
  const candidates = [];
  for (const line of lines) {
    const cleaned = cleanupDigestTitle(line);
    if (cleaned.length < 18 || cleaned.length > 180) {
      continue;
    }
    if (rejected.test(cleaned) || /unsubscribe|privacy policy|cookie|copyright|all rights reserved/i.test(cleaned)) {
      continue;
    }
    if (/^(by|authors?|pages?|published|available online)\b/i.test(cleaned)) {
      continue;
    }
    const hasTitleShape = /[a-zA-Z].*[a-zA-Z]/.test(cleaned)
      && !/[{}<>]/.test(cleaned)
      && cleaned.split(/\s+/).length >= 4;
    if (hasTitleShape && !candidates.includes(cleaned)) {
      candidates.push(cleaned);
    }
  }
  return candidates;
}

function cleanupDigestTitle(value) {
  return normalizeSpace(String(value || "")
    .replace(/\s*\|\s*.*$/g, "")
    .replace(/^(new article|article alert|research article|original article|review article)\s*[:\-]\s*/i, "")
    .replace(/\s+(abstract|full text|pdf)$/i, ""));
}

function isLikelyPaperTitle(title, context) {
  const cleaned = normalizeSpace(title);
  if (cleaned.length < 12 || cleaned.length > 240) {
    return false;
  }
  const subject = normalizeSpace(context.header.subject || "").toLowerCase();
  const lower = cleaned.toLowerCase();
  if (lower === subject) {
    return !isAlertLikeTitle(cleaned);
  }
  if (isAlertLikeTitle(cleaned)) {
    return false;
  }
  if (/unsubscribe|manage alerts|privacy policy|table of contents|latest articles|articles in press|current issue|volume \d+|issue \d+/i.test(cleaned)) {
    return false;
  }
  return /[a-zA-Z]/.test(cleaned) && cleaned.split(/\s+/).length >= 3;
}

function isAlertLikeTitle(value) {
  return /^(alert|alerts|e-?toc|toc|table of contents|contents alert|issue alert|journal alert)\b/i.test(value)
    || /\b(alert|table of contents|contents alert|issue alert|new issue|latest articles)\b/i.test(value);
}

function normalizeDoi(value) {
  const match = String(value || "").match(/\b10\.\d{4,9}\/[-._;()/:a-z0-9]+\b/i);
  return match ? match[0] : "";
}

function normalizePaperUrl(value) {
  const match = String(value || "").match(URL_PATTERN);
  return match ? match[0] : "";
}

function formatPaperDate(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) {
    return "未知日期";
  }
  return ymd(date);
}

function buildSourceMessageUrl(paper) {
  const messageId = String(paper.headerMessageId || "")
    .trim()
    .replace(/^<|>$/g, "");
  if (!messageId) {
    return "";
  }
  return `mid:${messageId}`;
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

function periodRange(endDate, periodDays) {
  const start = new Date(endDate);
  start.setDate(start.getDate() - periodDays + 1);
  start.setHours(0, 0, 0, 0);
  const end = new Date(endDate);
  end.setHours(23, 59, 59, 999);
  return { start, end };
}

function rangeDateKey(range, periodDays) {
  if (periodDays === 1) {
    return ymd(range.end);
  }
  return `${ymd(range.start)}_to_${ymd(range.end)}`;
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
