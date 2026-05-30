export async function collectMessageList(messageList) {
  const messages = [...(messageList?.messages || [])];
  let listId = messageList?.id;

  while (listId) {
    const next = await messenger.messages.continueList(listId);
    messages.push(...(next.messages || []));
    listId = next.id;
  }

  return dedupeMessages(messages);
}

export async function collectFolderMessages(folder) {
  const messageList = await messenger.messages.list(folder);
  return collectMessageList(messageList);
}

function dedupeMessages(messages) {
  const seen = new Set();
  const result = [];

  for (const message of messages) {
    const key = message.headerMessageId
      ? `header:${message.headerMessageId}`
      : `id:${message.folder?.id || ""}:${message.id}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(message);
  }

  return result;
}
