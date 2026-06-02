import { classifyWithHeuristics, deriveSourceGroupKey, deriveSourceKey } from "./classifier.js";
import { buildMessageContext } from "./messageContent.js";
import { collectFolderMessages } from "./messageLists.js";
import { findAcademicRoot } from "./folders.js";
import { createOrUpdateRule } from "./organizer.js";
import { getState, updateStats } from "../shared/storage.js";

const MAX_RECONSTRUCT_MESSAGES_PER_FOLDER = 120;
const MIN_RECONSTRUCT_CONFIDENCE = 0.45;

export async function reconstructRulesFromJournalFolders(settings) {
  const state = await getState();
  if (Object.keys(state.journalRules || {}).length > 0) {
    return { skipped: true, reason: "rules-already-exist", created: 0, foldersScanned: 0 };
  }

  let root;
  try {
    root = await findAcademicRoot(settings);
  } catch (error) {
    console.warn("Unable to inspect journal folders for rule reconstruction.", error);
    return { skipped: true, reason: "journal-root-unavailable", created: 0, foldersScanned: 0 };
  }
  if (!root) {
    return { skipped: true, reason: "journal-root-not-found", created: 0, foldersScanned: 0 };
  }

  const rootWithChildren = await messenger.folders.get(root.id, true);
  const journalFolders = flattenJournalFolders(rootWithChildren.subFolders || [], settings);
  let created = 0;
  let foldersScanned = 0;

  for (const folder of journalFolders) {
    try {
      const messages = (await collectFolderMessages(folder)).slice(0, MAX_RECONSTRUCT_MESSAGES_PER_FOLDER);
      if (!messages.length) {
        continue;
      }
      foldersScanned += 1;

      const candidates = [];
      const sourceCounts = new Map();
      for (const message of messages) {
        const context = await buildMessageContext(message, settings);
        const source = deriveSourceKey(context);
        const heuristic = classifyWithHeuristics(context);
        candidates.push({ message, context, source, heuristic });
        sourceCounts.set(source.sourceKey, (sourceCounts.get(source.sourceKey) || 0) + 1);
      }

      const seenSources = new Set();
      for (const candidate of candidates) {
        const { message, context, source, heuristic } = candidate;
        if (seenSources.has(source.sourceKey)) {
          continue;
        }
        seenSources.add(source.sourceKey);
        if ((sourceCounts.get(source.sourceKey) || 0) < 2 && (heuristic.confidence || 0) < MIN_RECONSTRUCT_CONFIDENCE) {
          continue;
        }

        await createOrUpdateRule({
          messageHeader: message,
          sourceFolder: message.folder || folder,
          settings,
          classification: {
            ...heuristic,
            isJournal: true,
            confidence: Math.max(heuristic.confidence || 0, 0.88),
            sourceKey: source.sourceKey,
            sourceType: source.sourceType,
            sourceGroupKey: heuristic.sourceGroupKey || deriveSourceGroupKey(context, folder.name),
            journalName: folder.name,
            folderId: folder.id,
            createFolderName: folder.name,
            reason: "插件启动时根据既有期刊文件夹和其中邮件重构"
          }
        });
        created += 1;
      }
    } catch (error) {
      console.warn("Failed to reconstruct rules from one journal folder.", {
        folderId: folder.id,
        folderName: folder.name,
        error
      });
    }
  }

  if (created > 0) {
    await updateStats({ lastRuleReconstructionAt: new Date().toISOString() });
  }

  return { skipped: false, created, foldersScanned };
}

function flattenJournalFolders(folders, settings) {
  const digestFolderName = settings.digestFolderName || "每日简报";
  const result = [];

  for (const folder of folders || []) {
    if (folder.name === digestFolderName) {
      continue;
    }
    result.push(folder);
    result.push(...flattenJournalFolders(folder.subFolders || [], settings));
  }

  return result;
}
