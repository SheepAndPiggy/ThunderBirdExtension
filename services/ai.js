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
    this.baseUrl = settings.aiBaseUrl;
    this.model = settings.aiModel;
    this.apiKey = settings.aiApiKey;
  }

  async createJsonChat(messages, options = {}) {
    if (!this.baseUrl || !this.model || !this.apiKey) {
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
          model: this.model,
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

  async classifyJournalMail(context, settings) {
    const bodyExcerpt = settings.allowBodySnippetForAI
      ? `Plain text excerpt:\n${context.textExcerpt}\n\nHTML stripped excerpt:\n${context.htmlTextExcerpt}`
      : "Body excerpt omitted because allowBodySnippetForAI is disabled.";

    return this.createJsonChat([
      {
        role: "system",
        content: [
          "You classify Thunderbird emails for an academic journal assistant.",
          "Return only valid JSON with keys: isJournal, confidence, journalName, sourceKey, reason.",
          "confidence must be a number from 0 to 1.",
          "journalName must be short and suitable as a mail folder name.",
          "sourceKey should be empty if you cannot identify a stable source."
        ].join(" ")
      },
      {
        role: "user",
        content: [
          `Subject: ${context.header.subject || ""}`,
          `From: ${context.header.author || ""}`,
          `Headers:\n${context.headersSummary}`,
          bodyExcerpt
        ].join("\n\n")
      }
    ], {
      maxTokens: 500
    });
  }

  async classifyJournalBatch({ candidates, existingFolders, existingRules, settings }) {
    return this.createJsonChat([
      {
        role: "system",
        content: [
          "You are classifying Thunderbird email metadata for an academic journal assistant.",
          "The extension already handled enabled rules and blacklisted sources locally; classify the remaining messages.",
          "Return only valid JSON in this exact shape:",
          '{"decisions":[{"messageId":123,"isJournal":true,"confidence":0.95,"journalName":"Nature","sourceKey":"email:alerts@example.com","target":{"mode":"existing","folderId":"abc","folderName":"Nature","createFolderName":""},"reason":"..."}]}',
          "target.mode must be one of existing, create, none.",
          "Use target.mode existing only when folderId is one of the provided existingFolders.",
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
            bodySnippetIncluded: Boolean(settings.allowBodySnippetForAI)
          },
          existingFolders,
          existingRules,
          candidates
        })
      }
    ], {
      maxTokens: 3500
    });
  }
}

export function createSummarizer(settings) {
  if (settings.aiProvider === "openai-compatible" && settings.allowRemoteAI) {
    console.info("Remote AI summarizer is not implemented yet; using mock summarizer.");
  }
  return new MockSummarizer();
}

export async function classifyWithOpenAICompatibleClient(context, settings) {
  if (!settings.allowRemoteAI) {
    throw new Error("Remote AI is disabled.");
  }

  const client = new OpenAICompatibleClient(settings);
  return client.classifyJournalMail(context, settings);
}

export async function classifyBatchWithOpenAICompatibleClient(payload, settings) {
  if (!settings.allowRemoteAI) {
    throw new Error("Remote AI is disabled.");
  }

  const client = new OpenAICompatibleClient(settings);
  return client.classifyJournalBatch({ ...payload, settings });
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
