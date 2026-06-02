import { htmlToText, normalizeSpace } from "../shared/text.js";
import { DEFAULT_AI_MODEL_ROUTING, DEFAULT_SETTINGS } from "../shared/storage.js";

const IMPORTANT_PAPER_SUMMARY_THRESHOLD = 0.55;

export class PaperEnricher {
  async enrich(paper, settings) {
    return paper;
  }
}

export class MockSummarizer {
  async summarizePaper(paper, settings) {
    const haystack = [
      paper.title,
      paper.abstract,
      paper.journal,
      paper.authors
    ].join(" ").toLowerCase();
    const positives = settings.positiveKeywords || [];
    const matched = positives.filter((keyword) => haystack.includes(String(keyword).toLowerCase()));

    if (matched.length) {
      return `规则判断：该条目匹配你的兴趣关键词“${matched.slice(0, 3).join("、")}”，建议优先查看。`;
    }

    if (paper.doi) {
      return "规则判断：检测到 DOI，可能是正式论文条目，可按需阅读摘要或全文。";
    }

    return "规则判断：邮件中识别到该学术条目，暂无远程 AI 解读。";
  }
}

export class OpenAICompatibleClient {
  constructor(settings) {
    this.settings = settings;
    this.baseUrl = DEFAULT_SETTINGS.aiBaseUrl;
    this.apiKey = settings.aiApiKey;
  }

  async createJsonChat(messages, options = {}) {
    const model = resolveAIModel(this.settings, options.modelTask);
    if (!this.baseUrl || !model || !this.apiKey) {
      throw new Error("OpenAI-compatible AI settings are incomplete.");
    }
    assertAllowedBaseUrl(this.baseUrl);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), options.timeoutMs ?? 45000);
    let response;
    try {
      response = await fetch(buildChatCompletionsUrl(this.baseUrl), {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${this.apiKey}`,
          "Content-Type": "application/json"
        },
        signal: controller.signal,
        body: JSON.stringify(buildRequestBody({
          model,
          messages,
          maxTokens: options.maxTokens,
          temperature: options.temperature,
          baseUrl: this.baseUrl
        }))
      });
    } catch (error) {
      if (error.name === "AbortError") {
        throw new Error("AI request timed out.");
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`AI request failed: ${response.status} ${text.slice(0, 240)}`);
    }

    const data = await response.json();
    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error("AI response did not include message content.");
    }

    return parseJsonObject(content);
  }

  async classifyJournalMail(context, settings, options = {}) {
    const bodyExcerpt = settings.allowBodySnippetForAI
      ? `Plain text excerpt:\n${context.textExcerpt}\n\nHTML stripped excerpt:\n${context.htmlTextExcerpt}`
      : "Body excerpt omitted because allowBodySnippetForAI is disabled.";
    const existingRule = options.existingRule
      ? {
        sourceKey: options.existingRule.sourceKey,
        sourceGroupKey: options.existingRule.sourceGroupKey || "",
        journalName: options.existingRule.journalName,
        folderId: options.existingRule.folderId,
        confidence: options.existingRule.confidence,
        reason: options.existingRule.reason
      }
      : null;

    return this.createJsonChat([
      {
        role: "system",
        content: [
          "You classify Thunderbird emails for an academic journal assistant.",
          "Return only valid JSON with keys: isJournal, confidence, journalName, sourceKey, reason, topicTags, importance, importanceReason.",
          "confidence must be a number from 0 to 1.",
          "journalName must be short and suitable as a mail folder name.",
          "journalName must be the actual journal/publication name, not a publisher name, marketing topic, subject area, alert type, or newsletter title.",
          "For AIP Publishing or Scitation topic alerts that do not clearly identify one journal, use journalName exactly 'AIP Publishing' and put the topic in topicTags.",
          "sourceKey should be empty if you cannot identify a stable source.",
          "topicTags must be 1-5 short academic labels such as review, dataset, benchmark, method, application, preprint, table-of-contents, special-issue, AI, NLP, physics, mathematics, medicine.",
          "importance must be one of high, medium, low, based on article density, user interest match, relevance, and urgency.",
          "Be strict: isJournal=true only for journal alert / table-of-contents / new issue / latest articles / articles-in-press emails that contain or clearly announce scholarly article listings.",
          "Do not classify editorial acknowledgments, submission status, review invitations, account notices, invoices, promotions, conferences, jobs, generic newsletters, or publisher marketing as journal alerts unless they clearly contain journal article listings.",
          "If an existingRule is provided, treat it only as a folder hint. It must not override the content of this specific email."
        ].join(" ")
      },
      {
        role: "user",
        content: [
          `Subject: ${context.header.subject || ""}`,
          `From: ${context.header.author || ""}`,
          `Headers:\n${context.headersSummary}`,
          `User interests:\n${settings.interestsText || ""}`,
          `Positive keywords:\n${JSON.stringify(settings.positiveKeywords || [])}`,
          `Negative keywords:\n${JSON.stringify(settings.negativeKeywords || [])}`,
          `Existing rule hint:\n${JSON.stringify(existingRule)}`,
          bodyExcerpt
        ].join("\n\n")
      }
    ], {
      maxTokens: 500,
      modelTask: options.existingRule ? "ruleVerification" : "singleClassification"
    });
  }

  async classifyJournalBatch({ candidates, existingFolders, existingRules, settings }) {
    return this.createJsonChat([
      {
        role: "system",
        content: [
          "You are classifying Thunderbird email metadata for an academic journal assistant.",
          "Every candidate is one email. Classify each email independently even when multiple emails share the same sourceKey or existingRule.",
          "An existingRule is only a folder hint for that candidate; it must not override the content of the specific email.",
          "Be strict: isJournal=true only for journal alert / table-of-contents / new issue / latest articles / articles-in-press emails that contain or clearly announce scholarly article listings.",
          "For journal messages, include topicTags as 1-5 short academic labels and importance as high, medium, or low.",
          "journalName must be the actual journal/publication name, not a publisher name, marketing topic, subject area, alert type, or newsletter title.",
          "For AIP Publishing or Scitation topic alerts that do not clearly identify one journal, use journalName exactly 'AIP Publishing', target an existing AIP Publishing folder if provided, and put the topic in topicTags.",
          "Set isJournal=false and target.mode=none for editorial acknowledgments, submission status, review invitations, account notices, invoices, promotions, conferences, jobs, generic newsletters, or publisher marketing unless the email clearly contains journal article listings.",
          "Return only valid JSON in this exact shape:",
          '{"decisions":[{"messageId":123,"isJournal":true,"confidence":0.95,"journalName":"Nature","sourceKey":"email:alerts@example.com","topicTags":["review","AI"],"importance":"high","importanceReason":"...","target":{"mode":"existing","folderId":"abc","folderName":"Nature","createFolderName":""},"reason":"..."}]}',
          "target.mode must be one of existing, create, none.",
          "Use target.mode existing only when folderId is one of the provided existingFolders.",
          "Prefer a candidate's existingRule.folderId only if that specific email is truly a journal alert for that journal.",
          "Use target.mode create when no existing folder fits; createFolderName must be a short safe folder name.",
          "Use target.mode none when the message should not be organized.",
          "Do not invent folder IDs."
        ].join(" ")
      },
      {
        role: "user",
        content: JSON.stringify({
          settings: {
            rootFolderName: settings.rootFolderName,
            classificationThreshold: settings.classificationThreshold,
            userInterests: settings.interestsText || "",
            positiveKeywords: settings.positiveKeywords || [],
            negativeKeywords: settings.negativeKeywords || [],
            bodySnippetIncluded: Boolean(settings.allowBodySnippetForAI)
          },
          existingFolders,
          existingRules,
          candidates
        })
      }
    ], {
      maxTokens: Math.min(12000, Math.max(3500, candidates.length * 260)),
      modelTask: "batchClassification"
    });
  }

  async reviewLowConfidenceJournalMail(context, preliminary, settings, options = {}) {
    const bodyExcerpt = settings.allowBodySnippetForAI
      ? `Plain text excerpt:\n${context.textExcerpt}\n\nHTML stripped excerpt:\n${context.htmlTextExcerpt}`
      : "Body excerpt omitted because allowBodySnippetForAI is disabled.";

    return this.createJsonChat([
      {
        role: "system",
        content: [
          "You are a stricter second-pass reviewer for uncertain academic journal email classification.",
          "Return only valid JSON with keys: isJournal, confidence, journalName, sourceKey, reason, topicTags, importance, importanceReason.",
          "Use isJournal=true only if the specific email is a journal alert / table-of-contents / new issue / latest articles / articles-in-press message containing scholarly article listings.",
          "journalName must be the actual journal/publication name. For AIP Publishing or Scitation topic alerts without a clear single journal, use journalName exactly 'AIP Publishing'.",
          "Use isJournal=false for editorial acknowledgments, submission status, review invitations, account notices, promotions, conferences, jobs, newsletters, or publisher marketing.",
          "confidence must be a number from 0 to 1.",
          "importance must be one of high, medium, low. topicTags must be short academic labels.",
          "Do not rely on source reputation alone; judge this email's content."
        ].join(" ")
      },
      {
        role: "user",
        content: [
          `Subject: ${context.header.subject || ""}`,
          `From: ${context.header.author || ""}`,
          `Headers:\n${context.headersSummary}`,
          `User interests:\n${settings.interestsText || ""}`,
          `Positive keywords:\n${JSON.stringify(settings.positiveKeywords || [])}`,
          `Negative keywords:\n${JSON.stringify(settings.negativeKeywords || [])}`,
          `Preliminary decision:\n${JSON.stringify(preliminary)}`,
          `Existing rule hint:\n${JSON.stringify(options.existingRule || null)}`,
          bodyExcerpt
        ].join("\n\n")
      }
    ], {
      maxTokens: 600,
      modelTask: "lowConfidenceReview"
    });
  }

  async extractPapersFromJournalMail(context, journal, settings) {
    if (!settings.allowBodySnippetForAI) {
      throw new Error("Body snippet sharing is disabled.");
    }

    const bodyText = buildFullDigestBodyText(context);
    const extractionHints = buildExtractionHints(bodyText);

    return this.createJsonChat([
      {
        role: "system",
        content: [
          "You extract paper entries from one academic journal alert email.",
          "Return only valid JSON in this exact shape:",
          '{"papers":[{"title":"...","authors":"...","journal":"...","doi":"...","url":"...","abstract":"..."}]}',
          "Extract every actual scholarly paper entry from the entire email, not just the first few entries or the first section.",
          "Preserve each paper title completely and verbatim. If a title is wrapped across adjacent lines, reconstruct the full title in the correct order.",
          "Use DOI, article URL, authors, abstract, article type, and surrounding metadata only to enrich the same paper entry, not as separate paper titles.",
          "Do not use the email subject, alert title, journal name, publisher name, section headings, volume/issue headings, 'New Articles available', 'Untitled Document', 'Available Online', unsubscribe text, or marketing text as a paper title.",
          "Never use author lists as paper titles. A comma-separated sequence of person names such as 'Bing Yi, Long Liu, Tianci Wang, Xiang Peng, Gil-Ho Yoon' belongs in authors, not title.",
          "A valid paper title is usually a specific research statement with at least several content words; it is not a journal alert label, not a table-of-contents label, and not a metadata line.",
          "Do not summarize or rewrite titles. Do not drop subtitles after colon, dash, or question mark when they are part of the title.",
          "When uncertain about authors, DOI, URL, or abstract, keep those fields empty but still include a valid title.",
          "Use bodyText as the only source of truth. Do not infer papers that are not present in bodyText.",
          "Before returning JSON, verify every title against bodyText: it must appear verbatim or be reconstructable from adjacent wrapped lines in the email.",
          "If a candidate line looks like authors, metadata, date, issue information, or navigation text, exclude it even if it appears near article links.",
          "Your JSON response is the single source of truth. Include every valid paper you can verify from bodyText.",
          "If the email contains no identifiable paper titles, return an empty papers array.",
          "Keep titles verbatim and concise. Use empty strings for missing fields."
        ].join(" ")
      },
      {
        role: "user",
        content: JSON.stringify({
          subject: context.header.subject || "",
          from: context.header.author || "",
          journal,
          extractionHints,
          bodyText
        })
      }
    ], {
      maxTokens: Math.min(12000, Math.max(2500, Math.floor((bodyText.length || 1000) / 3))),
      modelTask: "paperExtraction"
    });
  }

  async summarizeDigestOverview({ papers, dateKey, periodDays, messageCount, journalCount, settings }) {
    return this.createJsonChat([
      {
        role: "system",
        content: [
          "You write an overall Chinese summary for an academic paper digest.",
          "Return only valid JSON with keys: summary, themes, highlights.",
          "summary must be 2-4 concise Chinese sentences.",
          "Do not force unrelated journals into one shared research story.",
          "Write as a source-by-source digest: mention that journal alerts are independent sources and summarize notable updates by journal.",
          "themes must be an array of 3-6 short labels, preferably journal/source names or clearly separate topic buckets.",
          "highlights must be an array of 3-5 Chinese bullet strings. Prefix each highlight with the journal name when possible.",
          "Base your answer only on the provided paper metadata and user interests. Do not invent cross-journal connections."
        ].join(" ")
      },
      {
        role: "user",
        content: JSON.stringify({
          dateKey,
          periodDays,
          messageCount,
          journalCount,
          userInterests: settings.interestsText || "",
          positiveKeywords: settings.positiveKeywords || [],
          papers: papers.slice(0, 80).map((paper) => ({
            title: paper.title || "",
            journal: paper.journal || "",
            authors: paper.authors || "",
            relevanceScore: paper.relevanceScore || 0,
            summary: paper.summary || "",
            abstract: settings.allowBodySnippetForAI ? paper.abstract || "" : ""
          }))
        })
      }
    ], {
      maxTokens: 1200,
      modelTask: "digestOverview"
    });
  }

  async generateDigestGlossary({ papers, overview, settings }) {
    return this.createJsonChat([
      {
        role: "system",
        content: [
          "You build a compact glossary for an academic paper digest.",
          "Return only valid JSON with key terms.",
          "terms must be an array of 6-15 objects:",
          '{"terms":[{"term":"Navier-Stokes equations","explanation":"...","relevance":"..."}]}',
          "Pick technical terms that help an interdisciplinary researcher read the digest.",
          "Prefer concrete methods, equations, datasets, model families, evaluation concepts, and domain terms.",
          "Write explanation and relevance in Chinese. Keep each field concise.",
          "Do not include generic words such as article, research, method, framework, model unless the phrase is specific."
        ].join(" ")
      },
      {
        role: "user",
        content: JSON.stringify({
          userInterests: settings.interestsText || "",
          overview,
          positiveKeywords: settings.positiveKeywords || [],
          papers: papers.slice(0, 80).map((paper) => ({
            title: paper.title || "",
            journal: paper.journal || "",
            summary: paper.summary || "",
            abstract: settings.allowBodySnippetForAI ? paper.abstract || "" : "",
            relevanceScore: paper.relevanceScore || 0
          }))
        })
      }
    ], {
      maxTokens: 1800,
      modelTask: "digestGlossary"
    });
  }
}

function buildFullDigestBodyText(context) {
  const text = normalizeSpace(context.text || "");
  const htmlText = normalizeSpace(htmlToText(context.html || ""));
  return htmlText.length > text.length ? htmlText : text;
}

function buildExtractionHints(bodyText) {
  const text = String(bodyText || "");
  return {
    doiCount: (text.match(/\b10\.\d{4,9}\/[-._;()/:a-z0-9]+\b/gi) || []).length,
    articleMarkerCount: (text.match(/\b(research article|review article|article|abstract|doi|full text|pdf|available online)\b/gi) || []).length,
    likelyLongToc: text.length > 8000
  };
}

export class OpenAICompatibleSummarizer {
  constructor(settings) {
    this.client = new OpenAICompatibleClient(settings);
  }

  async summarizePaper(paper, settings) {
    const modelTask = Number(paper.relevanceScore || 0) >= IMPORTANT_PAPER_SUMMARY_THRESHOLD
      ? "importantPaperSummary"
      : "paperSummary";
    const result = await this.client.createJsonChat([
      {
        role: "system",
        content: [
          "You summarize academic paper metadata for a Chinese research digest.",
          "Return only valid JSON with key summary.",
          "Write 1-2 concise Chinese sentences.",
          "Mention why the item may matter to the user's interests when applicable.",
          "Do not invent claims beyond the provided title, authors, journal, DOI, URL, and abstract."
        ].join(" ")
      },
      {
        role: "user",
        content: JSON.stringify({
          userInterests: settings.interestsText || "",
          positiveKeywords: settings.positiveKeywords || [],
          negativeKeywords: settings.negativeKeywords || [],
          paper: {
            title: paper.title || "",
            authors: paper.authors || "",
            journal: paper.journal || "",
            doi: paper.doi || "",
            url: paper.url || "",
            abstract: settings.allowBodySnippetForAI ? paper.abstract || "" : ""
          }
        })
      }
    ], {
      maxTokens: 500,
      modelTask
    });
    return result.summary || "AI 未返回摘要。";
  }
}

export function createSummarizer(settings) {
  if (settings.aiProvider === "openai-compatible" && settings.allowRemoteAI) {
    return new OpenAICompatibleSummarizer(settings);
  }
  return new MockSummarizer();
}

export async function classifyWithOpenAICompatibleClient(context, settings, options = {}) {
  if (!settings.allowRemoteAI) {
    throw new Error("Remote AI is disabled.");
  }

  const client = new OpenAICompatibleClient(settings);
  return client.classifyJournalMail(context, settings, options);
}

export async function classifyBatchWithOpenAICompatibleClient(payload, settings) {
  if (!settings.allowRemoteAI) {
    throw new Error("Remote AI is disabled.");
  }

  const client = new OpenAICompatibleClient(settings);
  return client.classifyJournalBatch({ ...payload, settings });
}

export async function reviewLowConfidenceWithOpenAICompatibleClient(context, preliminary, settings, options = {}) {
  if (!settings.allowRemoteAI) {
    throw new Error("Remote AI is disabled.");
  }

  const client = new OpenAICompatibleClient(settings);
  return client.reviewLowConfidenceJournalMail(context, preliminary, settings, options);
}

export async function extractPapersWithOpenAICompatibleClient(context, journal, settings) {
  if (!settings.allowRemoteAI) {
    throw new Error("Remote AI is disabled.");
  }

  const client = new OpenAICompatibleClient(settings);
  return client.extractPapersFromJournalMail(context, journal, settings);
}

export async function summarizeDigestOverviewWithOpenAICompatibleClient(payload, settings) {
  if (!settings.allowRemoteAI) {
    throw new Error("Remote AI is disabled.");
  }

  const client = new OpenAICompatibleClient(settings);
  return client.summarizeDigestOverview({ ...payload, settings });
}

export async function generateDigestGlossaryWithOpenAICompatibleClient(payload, settings) {
  if (!settings.allowRemoteAI) {
    throw new Error("Remote AI is disabled.");
  }

  const client = new OpenAICompatibleClient(settings);
  return client.generateDigestGlossary({ ...payload, settings });
}

function buildChatCompletionsUrl(baseUrl) {
  const trimmed = String(baseUrl || "").replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

function parseJsonObject(content) {
  const cleaned = String(content)
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch (error) {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw error;
  }
}

function buildRequestBody({ model, messages, maxTokens, temperature, baseUrl }) {
  const body = {
    model,
    messages,
    stream: false,
    temperature: temperature ?? 0,
    max_tokens: maxTokens ?? 600,
    response_format: { type: "json_object" }
  };

  if (new URL(baseUrl).hostname === "api.deepseek.com") {
    body.thinking = { type: "disabled" };
  }

  return body;
}

function assertAllowedBaseUrl(baseUrl) {
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" || url.hostname !== "api.deepseek.com") {
    throw new Error("当前 manifest 只授权 https://api.deepseek.com/*。请使用 DeepSeek API Base URL，或先扩展 host 权限。");
  }
}

export function resolveAIModel(settings, taskKey = "default") {
  const routing = {
    ...DEFAULT_AI_MODEL_ROUTING,
    ...(settings.aiModelRouting || {})
  };
  const taskModel = normalizeSpace(routing[taskKey]);
  const fallbackModel = normalizeSpace(settings.aiModel || routing.default || DEFAULT_AI_MODEL_ROUTING.default);
  return taskModel || fallbackModel;
}
