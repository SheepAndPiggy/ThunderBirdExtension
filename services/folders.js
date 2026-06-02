import { makeTagKey, sanitizeFolderName } from "../shared/text.js";

export async function ensureJournalFolder(sourceFolder, settings, journalName) {
  const root = await ensureAcademicRoot(settings, sourceFolder);
  const account = await findAccountForFolder(root);
  const journal = await ensureFolderPath(root, [sanitizeFolderName(journalName)]);
  return { account, root, journal };
}

export async function ensureDigestFolder(settings) {
  if (settings.digestTargetFolderId) {
    try {
      return await messenger.folders.get(settings.digestTargetFolderId, false);
    } catch (error) {
      console.warn("Configured digest folder is unavailable, falling back to default folder.", error);
    }
  }

  const root = await ensureAcademicRoot(settings);
  return ensureFolderPath(root, [settings.digestFolderName || "每日简报"]);
}

export async function ensureAcademicRoot(settings, sourceFolder = null) {
  const parent = await resolveRootParent(settings, sourceFolder);
  return ensureFolderPath(parent, [settings.rootFolderName || "学术论文"]);
}

export async function findAcademicRoot(settings, sourceFolder = null) {
  const parent = await resolveRootParent(settings, sourceFolder);
  const rootName = sanitizeFolderName(settings.rootFolderName || "学术论文");
  const subFolders = await messenger.folders.getSubFolders(parent, false);
  return subFolders.find((folder) => folder.name === rootName) || null;
}

export async function ensureFolderPath(destination, segments) {
  let current = destination;
  for (const rawSegment of segments) {
    const childName = sanitizeFolderName(rawSegment);
    const subFolders = await messenger.folders.getSubFolders(current, false);
    const existing = subFolders.find((folder) => folder.name === childName);
    current = existing || await createFolderOrFindExisting(current, childName);
  }
  return current;
}

export async function getFolderPath(folder) {
  const parents = await messenger.folders.getParentFolders(folder, false);
  return [...parents].reverse().map((item) => item.name).concat(folder.name).join("/");
}

export async function findAccountForFolder(folder) {
  const accounts = await messenger.accounts.list();
  if (folder?.accountId) {
    const direct = accounts.find((account) => account.id === folder.accountId);
    if (direct) {
      return direct;
    }
  }

  for (const account of accounts) {
    if (folder && await accountContainsFolder(account, folder.id)) {
      return account;
    }
  }

  if (accounts[0]) {
    return accounts[0];
  }

  throw new Error("No Thunderbird account found.");
}

export async function listJournalFolders(settings) {
  const root = await ensureAcademicRoot(settings);
  return [await messenger.folders.get(root.id, true)];
}

export async function listJournalFolderChoices(settings) {
  const roots = await listJournalFolders(settings);
  const choices = [];

  for (const root of roots) {
    for (const folder of flattenFoldersWithPath(root.subFolders || [])) {
      if (folder.name === (settings.digestFolderName || "每日简报")) {
        continue;
      }
      choices.push({
        folderId: folder.id,
        name: folder.name,
        path: `${root.name}/${folder.path}`
      });
    }
  }

  return choices;
}

export async function ensureTag(label, color = "#2f7d32") {
  const key = makeTagKey(label);
  const tags = await messenger.messages.listTags();
  const existing = tags.find((tag) => tag.key === key || tag.tag === label);
  if (existing) {
    return existing.key;
  }

  await messenger.messages.createTag(key, label, color);
  return key;
}

async function resolveRootParent(settings, sourceFolder) {
  if (settings.rootParentFolderId) {
    try {
      return await messenger.folders.get(settings.rootParentFolderId, false);
    } catch (error) {
      console.warn("Configured root parent folder is unavailable, falling back to Local Folders.", error);
    }
  }

  const accounts = await messenger.accounts.list();
  const localAccount = accounts.find(isLocalFoldersAccount);
  if (localAccount) {
    return localAccount;
  }

  if (sourceFolder) {
    return findAccountForFolder(sourceFolder);
  }

  if (accounts[0]) {
    return accounts[0];
  }

  throw new Error("No Thunderbird account found.");
}

function isLocalFoldersAccount(account) {
  const value = [
    account?.id,
    account?.name,
    account?.type
  ].join(" ").toLowerCase();
  return account?.type === "none"
    || value.includes("local folders")
    || value.includes("本地文件夹");
}

async function createFolderOrFindExisting(parent, childName) {
  try {
    return await messenger.folders.create(parent, childName);
  } catch (error) {
    const subFolders = await messenger.folders.getSubFolders(parent, false);
    const existing = subFolders.find((folder) => folder.name === childName);
    if (existing) {
      return existing;
    }
    throw error;
  }
}

async function accountContainsFolder(account, folderId) {
  const folders = await messenger.folders.getSubFolders(account, true);
  return flattenFolders(folders).some((folder) => folder.id === folderId);
}

function flattenFolders(folders) {
  const result = [];
  const stack = [...(folders || [])];
  while (stack.length) {
    const folder = stack.pop();
    result.push(folder);
    stack.push(...(folder.subFolders || []));
  }
  return result;
}

function flattenFoldersWithPath(folders, prefix = "") {
  const result = [];
  for (const folder of folders || []) {
    const path = prefix ? `${prefix}/${folder.name}` : folder.name;
    result.push({ ...folder, path });
    result.push(...flattenFoldersWithPath(folder.subFolders || [], path));
  }
  return result;
}
