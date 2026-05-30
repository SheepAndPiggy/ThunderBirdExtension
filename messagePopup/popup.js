import { classifyMessage, deriveSourceKey } from "../services/classifier.js";
import { buildMessageContext } from "../services/messageContent.js";
import { getSettings } from "../shared/storage.js";

const fields = {
  subject: document.getElementById("subject"),
  from: document.getElementById("from"),
  received: document.getElementById("received"),
  source: document.getElementById("source"),
  journal: document.getElementById("journal"),
  confidence: document.getElementById("confidence"),
  reason: document.getElementById("reason"),
  status: document.getElementById("status")
};

try {
  const tabs = await messenger.tabs.query({ active: true, currentWindow: true });
  const message = await messenger.messageDisplay.getDisplayedMessage(tabs[0]?.id);

  if (!message) {
    throw new Error("No displayed message found. Open or select a message first.");
  }

  const settings = await getSettings();
  const context = await buildMessageContext(message, settings);
  const classification = await classifyMessage(context, settings);
  const source = deriveSourceKey(context);

  fields.subject.textContent = message.subject || "(no subject)";
  fields.from.textContent = message.author || "(unknown sender)";
  fields.received.textContent = context.headers.received?.[0] || "(no Received header)";
  fields.source.textContent = source.sourceKey;
  fields.journal.textContent = classification.journalName || "(unknown)";
  fields.confidence.textContent = String(classification.confidence);
  fields.reason.textContent = classification.reason || "";
} catch (error) {
  console.error(error);
  fields.status.textContent = error.message || String(error);
}
