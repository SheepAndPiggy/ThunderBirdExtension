# Academic Journal Assistant

Thunderbird MailExtension MVP for organizing academic journal alert emails.

## Features

- Listens for newly received mail with `messenger.messages.onNewMailReceived`.
- Uses local heuristic rules to identify journal, eTOC, latest-article, accepted-article, arXiv, DOI, PubMed, and publisher alert emails.
- Stores extension-owned rules, blacklist, digest exclusions, pending candidates, and settings in `messenger.storage.local`.
- Creates folders like `学术论文/Nature` through the Thunderbird folders API.
- Creates and reuses message tags, including the default `学术论文` tag and optional `Journal: ...` tags.
- Copies matched journal emails into journal folders, replaces tags on the original message, marks unread, and optionally stars matched journal emails.
- Tracks processed statistics by unique message instead of incrementing counters on every repeated scan.
- Adds message-list context menu actions for marking a source as a journal, blacklisting a source, reclassifying a message, and excluding a source from digests.
- Provides a popup action to scan every message in the currently selected folder and apply the same classification/organization pipeline.
- Generates a daily HTML digest for the previous day and imports it as an EML message.
- Provides an options page for settings, rules, blacklist, AI privacy settings, and digest settings.
- Can call an OpenAI-compatible chat-completions API for journal classification when remote AI is explicitly enabled.
- During manual folder scans, remote AI mode sends all messages without an existing enabled rule and outside the blacklist to AI in JSON batches, so the model can decide whether to ignore, use an existing journal folder, or request a new folder name.
- Manual scans expose lightweight progress state, group AI candidates by source, retry transient copy failures, and fall back gracefully when message bodies or previously selected folders are unavailable.

## Temporary Loading

1. Open Thunderbird.
2. Open Add-ons and Themes.
3. Use the temporary/debug add-on loading flow for MailExtensions.
4. Select this repository's `manifest.json`.
5. Open the add-on options page and review the defaults before receiving new mail.

## Minimum Thunderbird Version

The manifest currently requires Thunderbird `128.0` or later.

Relevant API reasons:

- `messages.listInlineTextParts()` is used to read inline plain text and HTML message parts.
- `folders.getSubFolders()` and `folders.create()` are used to traverse and create folders.
- `messages.import()` is used to import the generated digest EML.
- `messages.onNewMailReceived()` is used for new-mail processing.

## Permissions

- `accountsRead`: read account and folder metadata.
- `accountsFolders`: create journal and digest folders.
- `messagesRead`: read headers, message bodies, tags, and message lists.
- `messagesMove`: copy matched journal emails. Thunderbird uses this permission for both copy and move operations.
- `messagesUpdate`: update read state, tags, and flagged/starred state.
- `messagesTags`: create or update reusable message tags.
- `messagesImport`: import the daily digest EML.
- `storage`: save settings, rules, blacklist, and runtime stats.
- `alarms`: schedule the daily digest.
- `menus`: add message-list context menu actions.
- `notifications`: reserved for friendly error/status notifications in the next iteration.

The manifest includes `https://api.deepseek.com/*` so DeepSeek's official OpenAI-compatible API can be used without requesting `<all_urls>`.

## DeepSeek Setup

In the add-on options page:

1. Set `Provider` to `openai-compatible`.
2. Set `API Base URL` to `https://api.deepseek.com`.
3. Set `Model` to a current DeepSeek chat model from the official docs, such as `deepseek-v4-flash` or `deepseek-v4-pro`.
4. Paste your DeepSeek API key.
5. Enable `允许远程 AI 调用`.
6. Leave `允许发送正文片段` off unless you explicitly want message body excerpts sent for better classification.

The classifier calls `/chat/completions` with JSON output and falls back to local heuristics if the AI request fails.

Manual folder scanning sends message metadata in batches. Existing enabled rules and blacklisted sources are handled locally first; all other messages are sent to AI for classification. The AI must return decisions with `target.mode` set to `existing`, `create`, or `none`; existing folder choices are limited to folder IDs supplied by the extension, and new folders are created under the configured root folder.

The current manifest intentionally grants host access only to `https://api.deepseek.com/*`. Other OpenAI-compatible providers require adding explicit host permissions first.

## Current Limits

- The MVP does not create Thunderbird native message filters. Thunderbird's standard MailExtension APIs do not provide a native filter-management API for this use case, so this add-on implements extension-owned automatic rules.
- Paper parsing is based on email HTML/text and heuristics. Publisher templates vary, so not every paper item will parse perfectly.
- The MVP does not visit publisher pages, Crossref, Semantic Scholar, PubMed, or arXiv to enrich abstracts.
- Remote AI is off by default. The classifier supports OpenAI-compatible chat-completions providers; digest summarization still uses the local mock summarizer.
- Generated digest dates and recent scan status are stored locally to avoid duplicate imports and make repeated runs easier to diagnose.
- Mail priority is not modified. The current MailExtension update properties cover read state, tags, junk, and flagged/starred state, but not priority.
- The ranking layer is local and keyword based. `services/interestRanker.js` is the future extension point for LLM or embedding ranking.

## Development Validation

Run:

```sh
./scripts/validate.sh
```

The script validates the manifest JSON, checks required files, and verifies required permissions are declared. Full runtime validation still needs Thunderbird because the MailExtension APIs are only available inside Thunderbird.

## Next TODO

- Expand DeepSeek/OpenAI-compatible runtime checks with a real Thunderbird test profile.
- Add optional notifications for repeated folder, import, or network errors.
- Add publisher-specific paper parsers for common journal templates.
- Add richer tests with a JS runtime or Thunderbird extension test harness.
