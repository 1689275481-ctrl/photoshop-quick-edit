const { storage } = require("uxp");
const { localFileSystem: fs, formats } = storage;

async function cacheFolder(path) {
  if (!path) return fs.getTemporaryFolder();
  const normalized = path.replace(/\\/g, "/");
  if (!/^(?:[a-z]:\/|\/[^/]|\/\/[^/]+\/[^/]+)/i.test(normalized)) {
    throw new Error("请选择已有的缓存文件夹，或填写其完整路径。");
  }
  const encoded = normalized.split("/").map((segment, index) =>
    index === 0 && /^[a-z]:$/i.test(segment) ? segment : encodeURIComponent(segment)
  ).join("/");
  const url = encoded.startsWith("//") ? "file:" + encoded :
    "file://" + (encoded.startsWith("/") ? "" : "/") + encoded;
  let folder;
  try {
    folder = await fs.getEntryWithUrl(url);
  } catch (_) {
    throw new Error("无法访问缓存目录。请选择一个已存在、可写入的文件夹。");
  }
  if (!folder.isFolder) throw new Error("缓存地址必须是文件夹。");
  return folder;
}

async function writeResult(image, path) {
  const folder = await cacheFolder(path);
  let file;
  try {
    const name = `quick-edit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${image.extension}`;
    file = await folder.createFile(name, { overwrite: false });
    await file.write(image.bytes.buffer, { format: formats.binary });
    return file;
  } catch (_) {
    if (file) await removeTemporary(file);
    throw new Error("无法写入缓存目录。请检查写入权限或在设置里更换目录。");
  }
}

async function removeTemporary(file) {
  try { await file.delete(); } catch (_) { /* UXP can also clean its temporary folder. */ }
}

module.exports = { cacheFolder, writeResult, removeTemporary };
