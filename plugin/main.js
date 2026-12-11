const { storage } = require("uxp");
const { DEFAULT_URL, DEFAULT_MODEL, MODEL_PRESETS, PROTOCOLS, PROTOCOL_HINTS, modelPreset, isBanana3, RATIOS, SIZES, apiBase, generate } = require("./comfly");
const { regionTarget, validateTarget, recoveryTarget, setFrame, capture, placeResult, assertResultRatio, convertImageToJpeg, prepareTransparentResult } = require("./photoshop");
const { cacheFolder, writeResult, removeTemporary } = require("./cache");

const byId = id => document.getElementById(id);
// Photoshop can return null for a text field before its first native paint.
const fieldText = field => field.value ?? "";
const configStorageKey = "quick-edit-settings-v1";
const secretStorageKey = "quick-edit-api-key";
const menus = ["model", "ratio", "size", "count"];
const MAX_REFERENCE_IMAGES = 10;
const MAX_CONCURRENT_REGIONS = 4;
const initialModels = MODEL_PRESETS.map(item => ({ ...item, protocol: "auto" }));
let settings = { url: "", models: initialModels, selectedModel: DEFAULT_MODEL.id, size: "2K", count: 1 };
let legacyKeySite = DEFAULT_URL;
let ratio = "1:1";
let busy = false;
let openMenu = null;
let referenceImages = [];
let referenceQueue = Promise.resolve();
let referenceDrag = null;
let pasteInProgress = false;
let activity = "";
let notice = null;
let noticeTimer;

function readSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(configStorageKey));
    if (!saved || !Array.isArray(saved.models)) return;
    legacyKeySite = apiBase(saved.legacyKeySite || saved.url || DEFAULT_URL);
    const models = saved.models
      .filter(item => item && typeof item.id === "string" && item.id.trim())
      .map(item => {
        const id = item.id.trim();
        const preset = modelPreset(id);
        const storedSizes = Array.isArray(item.sizes) ? item.sizes.filter(size => SIZES.includes(size)) : [];
        const migratePreset = !item.protocol && preset && preset.id !== DEFAULT_MODEL.id;
        return {
          id, name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
          sizes: migratePreset ? preset.sizes : storedSizes,
          protocol: Object.prototype.hasOwnProperty.call(PROTOCOLS, item.protocol) &&
            (saved.autoRoutingVersion || item.protocol !== preset?.protocol) ? item.protocol : "auto"
        };
      })
      .filter(item => item.sizes.length);
    const availableModels = models.length ? models : initialModels;
    if (models.length && !saved.banana3Configured && !models.some(item => isBanana3(item.id,item.name))) {
      models.push(initialModels.find(item => item.id === "gemini-nano-banana-3"));
    }
    if (models.length && !saved.modelProtocolsConfigured) {
      for (const preset of initialModels.slice(1)) {
        if (!models.some(item => item.id.toLowerCase() === preset.id)) models.push(preset);
      }
    }
    const selectedModel = availableModels.some(item => item.id === saved.selectedModel)
      ? saved.selectedModel
      : availableModels[0].id;
    settings = {
      url: typeof saved.url === "string" && saved.url.trim() ? saved.url : "",
      cachePath: typeof saved.cachePath === "string" ? saved.cachePath : "",
      models: availableModels,
      selectedModel,
      transparent: saved.transparent === true,
      size: preferredSize(availableModels.find(item => item.id === selectedModel), saved.size),
      count: Number.isInteger(saved.count) && saved.count >= 1 && saved.count <= 4 ? saved.count : 1
    };
  } catch (_) { /* The initial settings are safe if storage is empty. */ }
}

function saveSettings(value) {
  localStorage.setItem(configStorageKey, JSON.stringify({ ...value, modelProtocolsConfigured: true, autoRoutingVersion: 1, banana3Configured: true, legacyKeySite }));
  settings = value;
}

function keySlot(url) {
  const site = apiBase(url);
  return site === legacyKeySite ? secretStorageKey : secretStorageKey + ":" + encodeURIComponent(site);
}

async function readKey(url) {
  try {
    const value = await storage.secureStorage.getItem(keySlot(url));
    if (!value) return "";
    if (typeof value === "string") return value;
    const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : value;
    // API tokens are printable ASCII. UXP secure storage returns bytes.
    let key = "";
    for (const byte of bytes) {
      if (byte < 33 || byte > 126) throw new Error("Invalid token bytes");
      key += String.fromCharCode(byte);
    }
    return key;
  } catch (error) {
    if (/not found|does not exist|no value|no entry/i.test(error.message || "")) return "";
    throw new Error("无法读取本机保存的 API Key。请在设置中重新填写并保存。");
  }
}

function clearNotice(scope) {
  if (!scope || notice?.scope === scope) {
    clearTimeout(noticeTimer);
    notice = null;
  }
  renderStatus();
}

function status(message, error = false, scope = "") {
  clearTimeout(noticeTimer);
  notice = { message, error, scope };
  if (!error) noticeTimer = setTimeout(() => clearNotice(), 4000);
  renderStatus();
}

function model() {
  return settings.models.find(item => item.id === settings.selectedModel) || settings.models[0];
}

function preferredSize(selectedModel, currentSize) {
  if (selectedModel.sizes.includes(currentSize)) return currentSize;
  return selectedModel.sizes.includes("2K") ? "2K" : selectedModel.sizes[0];
}

function positionMenu() {
  if (!openMenu) return;
  const popup = byId(openMenu + "-options");
  const area = byId("panel-body").getBoundingClientRect();
  const button = byId(openMenu + "-button").getBoundingClientRect();
  // UXP measures a previously hidden picker on a later frame. Size and
  // anchor it from the already-visible panel and button on the first click.
  const width = Math.min(openMenu === "count" ? 161 : 250, area.width);
  popup.style.width = width + "px";
  const lastLeft = area.width - width - 4;
  popup.style.marginLeft = Math.max(0, Math.min(button.left - area.left, lastLeft)) + "px";
}

function showMenu(name) {
  openMenu = name;
  if (name) {
    const prompt = byId("prompt");
    const readback = byId("prompt-readback");
    readback.textContent = prompt.value || prompt.placeholder;
    readback.classList.toggle("empty", !prompt.value);
  }
  // UXP draws its native multiline input above HTML. Keep the draft in
  // place and display a text copy until the picker closes.
  composer.classList.toggle("menu-open", Boolean(name));
  for (const menu of menus) {
    byId(menu + "-options").classList.toggle("is-hidden", menu !== name);
    byId(menu + "-button").setAttribute("aria-expanded", String(menu === name));
  }
  positionMenu();
}

function drawRatio(icon, value, size) {
  const [x, y] = value.split(":").map(Number);
  icon.style.width = Math.max(4, size * x / Math.max(x, y)) + "px";
  icon.style.height = Math.max(4, size * y / Math.max(x, y)) + "px";
}

function choice(className, label, selected, onClick) {
  const button = document.createElement("div");
  button.className = className;
  button.setAttribute("role", "button");
  button.tabIndex = 0;
  button.setAttribute("aria-pressed", String(selected));
  button.textContent = label;
  button.addEventListener("click", () => {
    if (button.getAttribute("aria-disabled") !== "true") onClick();
  });
  return button;
}

function renderChoices() {
  const selectedModel = model();
  byId("transparent-option").classList.toggle("is-hidden", !isBanana3(selectedModel.id, selectedModel.name));
  byId("transparent-background").checked = settings.transparent === true;
  byId("model-value").textContent = selectedModel.name;
  byId("model-button").setAttribute("title", selectedModel.name);
  byId("ratio-value").textContent = ratio;
  drawRatio(byId("ratio-current-icon"), ratio, 14);
  byId("size-button").textContent = settings.size;
  byId("count-button").textContent = "x" + settings.count;

  const models = byId("model-list");
  models.innerHTML = "";
  for (const item of settings.models) {
    models.appendChild(choice("model-choice", item.name, item.id === selectedModel.id, () => {
      saveSettings({ ...settings, selectedModel: item.id, size: preferredSize(item, settings.size) });
      showMenu(null);
      renderChoices();
    }));
  }

  const grid = byId("ratio-grid");
  grid.innerHTML = "";
  for (const option of RATIOS) {
    const button = choice("ratio-choice", option, option === ratio, () => chooseRatio(option));
    const icon = document.createElement("span");
    icon.className = "ratio-icon";
    icon.setAttribute("aria-hidden", "true");
    drawRatio(icon, option, 19);
    button.insertBefore(icon, button.firstChild);
    grid.appendChild(button);
  }

  const list = byId("size-list");
  list.innerHTML = "";
  for (const size of SIZES.filter(size => size !== "1.5K" || selectedModel.sizes.includes(size))) {
    const button = choice("size-choice", size, size === settings.size, () => {
      saveSettings({ ...settings, size });
      showMenu(null);
      renderChoices();
    });
    const disabled = !selectedModel.sizes.includes(size);
    button.setAttribute("aria-disabled", String(disabled));
    button.tabIndex = disabled ? -1 : 0;
    list.appendChild(button);
  }

  const countList = byId("count-list");
  countList.innerHTML = "";
  for (let count = 1; count <= 4; count++) {
    countList.appendChild(choice("count-choice", "x" + count, settings.count === count, () => {
      saveSettings({ ...settings, count });
      showMenu(null);
      renderChoices();
    }));
  }
}

function setBusy(value, message = "") {
  busy = value;
  activity = message;
  if (value) clearNotice();
  else renderStatus();
  for (const id of ["add-reference", "paste-reference", "model-button", "ratio-button", "size-button", "count-button", "settings-button", "send"]) {
    const control = byId(id);
    control.setAttribute("aria-disabled", String(value));
    if (control.tagName === "BUTTON") control.disabled = value;
  }
}

function encodeBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

function readClipboardFile(file) {
  if (typeof file.arrayBuffer === "function") return file.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("无法读取剪贴板中的图片。"));
    reader.readAsArrayBuffer(file);
  });
}

function imageMimeType(file) {
  const extension = file.name?.split(".").pop()?.toLowerCase();
  const formats = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    jpe: "image/jpeg",
    jfif: "image/jpeg",
    pjpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    bmp: "image/bmp",
    dib: "image/bmp",
    avif: "image/avif",
    tif: "image/tiff",
    tiff: "image/tiff",
    heic: "image/heic",
    heif: "image/heif",
    psd: "image/vnd.adobe.photoshop"
  };
  const mime = String(file.type || "").toLowerCase().split(";")[0].trim();
  if (mime === "image/jpg" || mime === "image/pjpeg" || mime === "image/jfif") return "image/jpeg";
  if (mime.startsWith("image/") && Object.values(formats).includes(mime)) return mime;
  if (mime === "application/octet-stream" || mime === "application/x-photoshop") return formats[extension] || "";
  return formats[extension] || "";
}

function sniffImageMimeType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  if (bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 0x2a))) return "image/tiff";
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(...bytes.subarray(8, 12)).toLowerCase();
    if (brand.startsWith("hei")) return "image/heic";
    if (brand === "mif1" || brand === "msf1") return "image/heif";
    if (brand === "avif" || brand === "avis") return "image/avif";
  }
  if (bytes.length >= 4 && bytes[0] === 0x38 && bytes[1] === 0x42 && bytes[2] === 0x50 && bytes[3] === 0x53) {
    return "image/vnd.adobe.photoshop";
  }
  return "";
}

function wrapBitmapDib(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return bytes;
  if (bytes.length < 40) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = view.getUint32(0, true);
  if (headerSize < 40 || headerSize > bytes.length) return null;
  const bitsPerPixel = view.getUint16(14, true);
  const compression = view.getUint32(16, true);
  const usedColors = view.getUint32(32, true);
  let pixelOffset = headerSize;
  if (headerSize === 40 && compression === 3) pixelOffset += 12;
  if (headerSize === 40 && compression === 6) pixelOffset += 16;
  if (bitsPerPixel <= 8) pixelOffset += (usedColors || (1 << bitsPerPixel)) * 4;
  if (pixelOffset > bytes.length) return null;

  const bitmap = new Uint8Array(14 + bytes.length);
  const bitmapView = new DataView(bitmap.buffer);
  bitmap[0] = 0x42;
  bitmap[1] = 0x4d;
  bitmapView.setUint32(2, bitmap.length, true);
  bitmapView.setUint32(10, 14 + pixelOffset, true);
  bitmap.set(bytes, 14);
  return bitmap;
}

async function addReferenceData(name, mimeType, bytes, file) {
  const task = referenceQueue.then(() => addReferenceDataNow(name, mimeType, bytes, file));
  referenceQueue = task.catch(() => {});
  return task;
}

async function addReferenceDataNow(name, mimeType, bytes, file) {
  if (!mimeType || mimeType === "application/octet-stream") mimeType = sniffImageMimeType(bytes);
  if (!mimeType) throw new Error("无法识别图片格式。请使用 PNG、JPG、WebP、AVIF、GIF、BMP、TIFF、HEIC 或 PSD。");
  if (bytes.length > 15 * 1024 * 1024) throw new Error("单张参考图片不能超过 15 MB。");
  const directlySupported = ["image/png", "image/jpeg", "image/webp"].includes(mimeType);
  let image = directlySupported ? { mimeType, bytes } : null;
  let temporaryFile;
  try {
    if (!image) {
      if (!file) {
        const extensionByMime = {
          "image/gif": "gif",
          "image/bmp": "bmp",
          "image/avif": "avif",
          "image/tiff": "tiff",
          "image/heic": "heic",
          "image/heif": "heif",
          "image/vnd.adobe.photoshop": "psd"
        };
        const extension = extensionByMime[mimeType];
        if (!extension) throw new Error("无法识别剪贴板图片格式。请使用“+”按钮选择图片文件。");
        const folder = await storage.localFileSystem.getTemporaryFolder();
        temporaryFile = await folder.createFile(`quick-edit-reference-${Date.now()}.${extension}`);
        await temporaryFile.write(bytes.buffer, { format: storage.formats.binary });
        file = temporaryFile;
      }
      image = await convertImageToJpeg(file);
    }
  } finally {
    if (temporaryFile) {
      try { await temporaryFile.delete(); } catch (_) { /* The temporary folder can clean up this file. */ }
    }
  }

  if (referenceImages.length >= MAX_REFERENCE_IMAGES) throw new Error("最多添加 10 张参考图片。");
  if (image.bytes.length > 15 * 1024 * 1024 ||
      referenceImages.reduce((total, reference) => total + reference.bytes, 0) + image.bytes.length > 25 * 1024 * 1024) {
    throw new Error("参考图片总大小不能超过 25 MB，每张图片不能超过 15 MB。");
  }
  const data = encodeBase64(image.bytes);
  referenceImages.push({
    name: name || "clipboard-image",
    mimeType: image.mimeType,
    data,
    bytes: image.bytes.length,
    preview: `data:${image.mimeType};base64,${data}`
  });
  renderReferences();
}

async function addReference(file) {
  const task = referenceQueue.then(() => addReferenceNow(file));
  referenceQueue = task.catch(() => {});
  return task;
}

async function addReferenceNow(file) {
  const buffer = typeof file.read === "function"
    ? await file.read({ format: storage.formats.binary })
    : await readClipboardFile(file);
  const bytes = new Uint8Array(buffer);
  if (!bytes.length) throw new Error("参考图片为空。");
  const mimeType = imageMimeType(file) || sniffImageMimeType(bytes);
  await addReferenceDataNow(file.name || "clipboard-image", mimeType, bytes, file);
}

function readBlob(blob) {
  if (typeof blob.arrayBuffer === "function") return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("无法读取剪贴板中的图片。"));
    reader.readAsArrayBuffer(blob);
  });
}

async function addClipboardFormats(contents, source, diagnostics) {
  const added = [];
  const formats = Object.entries(contents || {});
  diagnostics.push(`${source} 格式：${formats.map(([type]) => type).join(", ") || "空"}`);
  for (const [type, value] of formats) {
    const mimeType = type.toLowerCase().split(";")[0].trim();
    if (!mimeType.startsWith("image/") && mimeType !== "application/x-qt-image") continue;
    const data = value && typeof value === "object" && !(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value)
      ? value.data ?? value.base64 ?? value
      : value;
    let bytes;
    if (typeof data === "string") {
      const dataUrl = data.match(/^data:image\/[^;,]+;base64,(.*)$/is);
      const encoded = dataUrl ? dataUrl[1] : data.replace(/\s/g, "");
      try {
        const binary = atob(encoded);
        bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
      } catch (_) {
        diagnostics.push(`${type} 不是可读取的 Base64 图片数据`);
        continue;
      }
    } else if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else if (data && typeof data.arrayBuffer === "function") {
      bytes = new Uint8Array(await data.arrayBuffer());
    } else {
      diagnostics.push(`${type} 数据类型不支持`);
      continue;
    }

    const dib = mimeType === "image/bmp" || mimeType === "application/x-qt-image" ? wrapBitmapDib(bytes) : null;
    if (dib) bytes = dib;
    const detectedMimeType = imageMimeType({ type: mimeType }) || sniffImageMimeType(bytes) || (dib ? "image/bmp" : "");
    if (!detectedMimeType) {
      diagnostics.push(`${type} 内容无法识别为图片`);
      continue;
    }
    await addReferenceData("clipboard-image", detectedMimeType, bytes);
    added.push(detectedMimeType);
    break; // This map contains alternative representations of one clipboard item.
  }
  return added;
}

async function readClipboardImages(diagnostics) {
  const added = [];
  const clipboard = navigator.clipboard;
  if (!clipboard) {
    diagnostics.push("Photoshop 未提供 navigator.clipboard");
    return added;
  }

  if (typeof clipboard.read === "function") {
    let contents;
    try {
      contents = await clipboard.read();
    } catch (error) {
      diagnostics.push(`read() 失败：${error.message || error}`);
    }
    if (Array.isArray(contents)) {
      for (const item of contents) {
        for (const type of item.types || []) {
          let bytes;
          try {
            bytes = new Uint8Array(await readBlob(await item.getType(type)));
          } catch (error) {
            diagnostics.push(`${type} 读取失败：${error.message || error}`);
            continue;
          }
          const mimeType = imageMimeType({ type }) || sniffImageMimeType(bytes);
          if (!mimeType) continue;
          await addReferenceData("clipboard-image", mimeType, bytes);
          added.push(mimeType);
          break; // Multiple MIME types on the same clipboard item describe one image.
        }
      }
    } else if (contents) {
      added.push(...await addClipboardFormats(contents, "read()", diagnostics));
    }
    if (added.length) return added;
  } else {
    diagnostics.push("navigator.clipboard.read() 不可用");
  }

  if (typeof clipboard.getContent === "function") {
    let contents;
    try {
      contents = await clipboard.getContent();
    } catch (error) {
      diagnostics.push(`getContent() 失败：${error.message || error}`);
    }
    if (contents) added.push(...await addClipboardFormats(contents, "getContent()", diagnostics));
  } else {
    diagnostics.push("Photoshop 未提供 clipboard.getContent()");
  }
  return added;
}

async function readWindowsClipboardImage(diagnostics) {
  try {
    const response = await fetch("http://127.0.0.1:17843/clipboard", {
      cache: "no-store", headers: { "X-Quick-Edit": "clipboard" }
    });
    if (response.status === 404) {
      diagnostics.push("Windows 剪贴板当前没有图片");
      return null;
    }
    if (!response.ok) throw new Error(`本机剪贴板服务返回 HTTP ${response.status}`);
    const buffer = typeof response.arrayBuffer === "function"
      ? await response.arrayBuffer()
      : await readBlob(await response.blob());
    const bytes = new Uint8Array(buffer);
    return { mimeType: "image/png", bytes };
  } catch (error) {
    diagnostics.push(`本机图片剪贴板不可用：${error.message || error}`);
    return null;
  }
}

async function pasteReferenceImages(event, quiet = false) {
  if (pasteInProgress || busy) return;
  pasteInProgress = true;
  const data = event?.clipboardData;
  try {
    clearNotice("references");
    const diagnostics = [];
    const clipboardTypes = Array.from(data?.types || []);
    if (clipboardTypes.length) diagnostics.push(`粘贴事件格式：${clipboardTypes.join(", ")}`);
    const files = Array.from(data?.files || []);
    if (!files.length) {
      files.push(...Array.from(data?.items || [])
        .filter(item => item.kind === "file" && (item.type?.toLowerCase().startsWith("image/") || !item.type))
        .map(item => item.getAsFile())
        .filter(Boolean));
    }
    if (files.length) {
      for (const file of files) await addReference(file);
      return;
    }

    const images = await readClipboardImages(diagnostics);
    if (images.length) return;

    const windowsImage = await readWindowsClipboardImage(diagnostics);
    if (windowsImage) {
      await addReferenceData("clipboard-image", windowsImage.mimeType, windowsImage.bytes);
      return;
    }

    if (quiet) return;
    const localStatus = diagnostics[diagnostics.length - 1] || "";
    status(localStatus.startsWith("Windows 剪贴板当前没有图片")
      ? "剪贴板里没有图片。截图后再粘贴，或从文件添加。"
      : "无法读取图片剪贴板，请确认快捷改图后台助手已启动。", true, "references");
  } catch (error) {
    if (!quiet) status(error.message || "无法读取剪贴板内容。请用“+”按钮选择图片文件。", true, "references");
  } finally {
    pasteInProgress = false;
    renderStatus();
  }
}

function moveReference(from, to) {
  if (busy || from === to || !referenceImages[from] || to < 0 || to >= referenceImages.length) return;
  const [image] = referenceImages.splice(from, 1);
  referenceImages.splice(to, 0, image);
  renderReferences();
}

function renderReferences() {
  const list = byId("reference-list");
  list.innerHTML = "";
  list.classList.toggle("is-hidden", referenceImages.length === 0);
  for (const [index, reference] of referenceImages.entries()) {
    const item = document.createElement("div");
    item.className = "reference-item";
    item.dataset.referenceIndex = String(index);
    const image = document.createElement("img");
    image.className = "reference-preview";
    image.src = reference.preview;
    image.alt = reference.name;
    image.draggable = false;
    const number = document.createElement("span");
    number.className = "reference-number";
    number.textContent = String(index + 1);
    const remove = document.createElement("div");
    remove.className = "reference-remove";
    remove.setAttribute("role", "button");
    remove.tabIndex = 0;
    remove.title = `删除第 ${index + 1} 张参考图`;
    remove.setAttribute("aria-label", remove.title);
    const cross = document.createElement("img");
    cross.src = "icons/remove.png";
    cross.alt = "";
    cross.draggable = false;
    remove.appendChild(cross);
    remove.addEventListener("click", () => {
      if (busy) return;
      referenceImages.splice(index, 1);
      renderReferences();
    });
    item.addEventListener("mousedown", event => {
      if (busy || event.button !== 0 || event.target.closest(".reference-remove")) return;
      referenceDrag = { index, startX: event.clientX, startY: event.clientY, dropIndex: index, moved: false };
    });
    item.appendChild(image);
    item.appendChild(number);
    item.appendChild(remove);
    if (referenceImages.length > 1) {
      const tools = document.createElement("div");
      tools.className = "reference-order";
      for (const offset of [-1, 1]) {
        const move = document.createElement("button");
        move.type = "button";
        move.className = "reference-nudge";
        move.textContent = offset < 0 ? "‹" : "›";
        move.setAttribute("aria-label", offset < 0 ? "参考图左移" : "参考图右移");
        move.disabled = index + offset < 0 || index + offset >= referenceImages.length;
        move.addEventListener("mousedown", event => event.stopPropagation());
        move.addEventListener("click", () => moveReference(index, index + offset));
        tools.appendChild(move);
      }
      item.appendChild(tools);
    }
    list.appendChild(item);
  }
  clearNotice("references");
}

document.addEventListener("mousemove", event => {
  if (!referenceDrag || !referenceImages[referenceDrag.index]) return;
  if (Math.abs(event.clientX - referenceDrag.startX) + Math.abs(event.clientY - referenceDrag.startY) < 6) return;
  referenceDrag.moved = true;
  const list = byId("reference-list");
  const items = Array.from(list.children).filter((item, index) => index !== referenceDrag.index);
  referenceDrag.dropIndex = items.filter(item => {
    const bounds = item.getBoundingClientRect();
    return event.clientX > bounds.left + bounds.width / 2;
  }).length;
  list.children[referenceDrag.index]?.classList.add("is-dragging");
});

document.addEventListener("mouseup", () => {
  if (!referenceDrag) return;
  const { index: from, dropIndex, moved } = referenceDrag;
  referenceDrag = null;
  if (!moved || from < 0 || from >= referenceImages.length) return;
  byId("reference-list").children[from]?.classList.remove("is-dragging");
  moveReference(from, dropIndex);
});

async function addDroppedReferences(event) {
  event.preventDefault();
  if (busy) return;
  const transfer = event.dataTransfer;
  const files = Array.from(transfer?.files || []);
  if (!files.length) {
    files.push(...Array.from(transfer?.items || [])
      .filter(item => item.kind === "file")
      .map(item => item.getAsFile())
      .filter(Boolean));
  }
  if (!files.length) files.push(...Array.from(transfer?.uxpEntries || []).filter(entry => entry.isFile));
  if (files.length === 0) {
    const formats = Array.from(transfer?.types || []);
    status(`Photoshop 收到拖放，但没有提供文件条目${formats.length ? `（${formats.join(", ")}）` : ""}。请用“+”按钮选择文件。`, true, "references");
    return;
  }
  try {
    for (const file of files) await addReference(file);
  } catch (error) {
    status(error.message || "无法读取拖入的图片。", true, "references");
  }
}

const composer = byId("composer");
composer.addEventListener("dragenter", event => {
  if (!busy && event.dataTransfer) {
    event.preventDefault();
    composer.classList.add("is-file-dragover");
    renderStatus();
  }
});
composer.addEventListener("dragover", event => {
  if (event.dataTransfer) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }
});
composer.addEventListener("dragleave", event => {
  if (!composer.contains(event.relatedTarget)) {
    composer.classList.remove("is-file-dragover");
    renderStatus();
  }
});
composer.addEventListener("drop", event => {
  composer.classList.remove("is-file-dragover");
  renderStatus();
  if (event.dataTransfer) void addDroppedReferences(event);
});

async function chooseReferenceImages() {
  if (busy) return;
  try {
    const files = await storage.localFileSystem.getFileForOpening({
      allowMultiple: true,
      types: ["png", "jpg", "jpeg", "jpe", "jfif", "pjpeg", "webp", "avif", "gif", "bmp", "dib", "tif", "tiff", "heic", "heif", "psd"]
    });
    for (const file of files || []) await addReference(file);
  } catch (error) {
    status(error.message, true, "references");
  }
}

async function chooseRatio(value) {
  if (busy) return;
  showMenu(null);
  setBusy(true, "正在定位绿色选框…");
  try {
    await setFrame(value);
    ratio = value;
    renderChoices();
    status("拖动绿色选框定位，用自由变换等比缩放，再输入提示词发送。");
  } catch (error) {
    status(error.message, true);
  } finally {
    setBusy(false);
  }
}

async function generateOne(request) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort();
      reject(new Error("等待生成超时。请在服务商后台确认任务状态。"));
    }, 240000);
  });
  try {
    return await Promise.race([timeout, generate({ ...request, signal: controller?.signal })]);
  } finally {
    clearTimeout(timer);
  }
}

async function generationKey(url) {
  if (!url) throw new Error("请先在设置里填写服务商的 API 地址和 API Key。");
  const key = await readKey(url);
  if (!key) throw new Error("请先在设置里填写 API Key。");
  return key;
}

const regionTasks = [];
const queueColors = new Map();
let nextRegion = 0;
let activeRegions = 0;
let queueExpanded = false;

function regionLabel(number) {
  let label = "";
  for (; number > 0; number = Math.floor((number - 1) / 26)) {
    label = String.fromCharCode(65 + (number - 1) % 26) + label;
  }
  return label;
}

function phaseText(task) {
  const progress = `${Math.min(task.placed + 1, task.count)}/${task.count}`;
  switch (task.phase) {
    case "waiting": return "等待中";
    case "generating": return `生成 ${progress}`;
    case "placing": return `贴回 ${progress}`;
    case "done": return `已贴回 ${task.placed} 张`;
    case "failed": return `已贴回 ${task.placed}/${task.count}，${task.error}`;
    default: return "";
  }
}

function shortName(name) {
  const chars = Array.from(name.replace(/\.(psd|psb)$/i, ""));
  return chars.length > 12 ? chars.slice(0, 7).join("") + "…" + chars.slice(-4).join("") : chars.join("");
}

function textNode(tag, className, value) {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = value;
  return el;
}

function renderStatus(queueChanged = false) {
  const element = byId("status");
  const groups = new Map();
  for (const task of regionTasks) {
    const id = task.job.documentID;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(task);
    if (!queueColors.has(id)) {
      let n = 0;
      const used = new Set(queueColors.values());
      while (used.has(n)) n++;
      queueColors.set(id, n);
    }
  }
  for (const id of queueColors.keys()) if (!groups.has(id)) queueColors.delete(id);
  const progress = activity || (pasteInProgress ? "正在读取剪贴板…" : "") ||
    (composer.classList.contains("is-file-dragover") ? "松开鼠标添加参考图。" : "");
  const message = progress || notice?.message;
  element.innerHTML = "";
  const makeRow = (text, style = "", title = "") => {
    const row = textNode("div", "status-line " + style, text);
    row.title = title ? title + " · " + text : text;
    element.appendChild(row);
    return row;
  };
  if (!groups.size) {
    const parts = [`参考图 ${referenceImages.length} 张`];
    if (message) parts.push(message);
    else if (!referenceImages.length && !fieldText(byId("prompt")).trim()) parts.push("点击比例可创建选框。");
    makeRow(parts.join(" · "), !progress && notice?.error ? "error" : "");
  }
  const names = Array.from(groups.values(), tasks => shortName(tasks[0].job.documentName));
  for (const [id, tasks] of groups) {
    const current = tasks.filter(t => t.phase !== "waiting" && t.phase !== "done");
    const waiting = tasks.filter(t => t.phase === "waiting");
    const parts = current.map(t => t.label + " " + (t.phase === "failed" ? (t.needsPosition ? "需定位" : "失败，查看队列") : phaseText(t)));
    if (waiting.length) parts.push(waiting.length === 1 ? waiting[0].label + " 等待中" : waiting.length + " 个区域等待");
    if (!parts.length) parts.push("已贴回 " + tasks.reduce((sum,t)=>sum+t.placed,0) + " 张");
    const full = tasks[0].job.documentName;
    const name = shortName(full);
    const suffix = names.filter(n => n === name).length > 1 ? " #" + id : "";
    const color = queueColors.get(id);
    const row = makeRow(name + suffix + " · " + parts.join(" · "), groups.size > 1 ? "project-color-" + color % 8 : "", full);
    if (groups.size > 1 && color >= 8) {
      const light = typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-color-scheme: light), (prefers-color-scheme: lightest)").matches;
      row.style.color = `hsl(${Math.round(color * 137.508) % 360}, 65%, ${light ? 24 : 83}%)`;
    }
  }
  // Keep panel notices next to the queue control, outside the per-document rows.
  const note = byId("queue-notice");
  note.textContent = groups.size ? message || "" : "";
  note.title = note.textContent;
  note.classList.toggle("is-hidden", !note.textContent);
  note.classList.toggle("error", Boolean(notice?.error && !progress));
  byId("queue-toggle").textContent = regionTasks.length ? "队列 " + regionTasks.length : "队列";
  if (queueExpanded && queueChanged) renderQueueDetail();
}

function renderQueueDetail() {
  const list = byId("queue-list");
  list.innerHTML = "";
  if (!regionTasks.length) list.appendChild(textNode("div", "hint", "当前没有区域任务。"));
  for (const task of regionTasks) {
    const row = document.createElement("div");
    row.className = "queue-item";
    if (task.preview) {
      const image = document.createElement("img");
      image.src = task.preview;
      image.alt = "区域 " + task.label;
      row.appendChild(image);
    }
    const body = document.createElement("div");
    body.className = "queue-copy";
    body.appendChild(textNode("div","queue-title",shortName(task.job.documentName)+" · "+task.label+" · "+task.job.ratio+" · ×"+task.count));
    const snippet = textNode("div","queue-prompt",task.prompt);
    snippet.title = task.prompt;
    body.appendChild(snippet);
    body.appendChild(textNode("div","queue-state",phaseText(task)));
    row.appendChild(body);
    const actions = document.createElement("div");
    const button = (label, fn) => {
      const el = textNode("button","text-button",label);
      el.type = "button";
      el.addEventListener("click", fn);
      actions.appendChild(el);
    };
    if (task.phase === "waiting" || task.phase === "failed") {
      if (task.phase === "failed" && (task.file || task.image || task.needsPosition)) {
        if (task.needsPosition) button("用当前选框定位", () => relocateTask(task));
        else button("重试贴回", () => retryPlacement(task));
      }
      button(task.phase === "waiting" ? "取消" : "移除", () => discardTask(task));
    }
    row.appendChild(actions);
    list.appendChild(row);
  }
}

function discardTask(task) {
  const i = regionTasks.indexOf(task);
  if (i < 0 || !["waiting","failed","done"].includes(task.phase)) return;
  regionTasks.splice(i, 1);
  if (task.file && !task.cachePath) void removeTemporary(task.file);
  renderStatus(true);
}

function retryPlacement(task) {
  if (task.phase !== "failed" || (!task.file && !task.image && !task.needsPosition)) return;
  if (!task.file) task.cachePath = settings.cachePath;
  task.phase = "waiting";
  task.error = "";
  task.needsPosition = false;
  pumpQueue();
}

function relocateTask(task) {
  try {
    Object.assign(task.job, recoveryTarget(task.job));
    retryPlacement(task);
  } catch (e) { status(e.message, true); }
}

function pumpQueue() {
  while (activeRegions < MAX_CONCURRENT_REGIONS) {
    const task = regionTasks.find(t => t.phase === "waiting");
    if (!task) break;
    task.phase = task.file || task.image ? "placing" : "generating";
    activeRegions++;
    void runRegion(task);
  }
  renderStatus(true);
}

async function runRegion(task) {
  try {
    while (task.placed < task.count) {
      if (!task.image && !task.file) {
        await validateTarget(task.job);
        task.phase = "generating";
        renderStatus(true);
        const image = await generateOne(task.request);
        assertResultRatio(image, task.job.ratio);
        task.image = image;
      }
      task.phase = "placing";
      renderStatus(true);
      if (!task.file) {
        if (task.request.transparent) task.image = await prepareTransparentResult(task.image);
        task.file = await writeResult(task.image, task.cachePath);
        task.image = null;
      }
      await placeResult(task.job, task.file, task.name + " · " + task.label + " · 第 " + (task.placed + 1) + " 张");
      task.placed++;
      const placedFile = task.file;
      task.file = null;
      if (!task.cachePath) await removeTemporary(placedFile);
    }
    task.phase = "done";
    task.request = task.preview = null;
    setTimeout(() => discardTask(task), 4500);
  } catch (error) {
    task.phase = "failed";
    task.error = error.message || String(error);
    task.needsPosition = Boolean(error.needsPosition);
    if (!task.file && !task.image && !task.needsPosition) task.request = task.preview = null;
  } finally {
    activeRegions--;
    pumpQueue();
  }
}

async function send() {
  if (busy) return;
  showMenu(null);
  const prompt = fieldText(byId("prompt")).trim();
  if (!prompt) {
    status("请输入需要修改的内容。", true, "prompt");
    byId("prompt").focus();
    return;
  }
  setBusy(true, "正在读取选框内的盖印画面…");
  try {
    // Capture the document, rectangle and settings before the first await.
    const target = regionTarget();
    const { id, name, protocol } = model();
    const transparent = settings.transparent === true && isBanana3(id, name);
    const { url, size, count, cachePath } = settings;
    if (pasteInProgress) throw new Error("剪贴板图片读取中，完成后请再提交。");
    const references = referenceImages.map(({mimeType, data}) => ({mimeType, data}));
    const job = await capture(target);
    const key = await generationKey(url);
    if (!RATIOS.includes(job.ratio)) throw new Error("请重新选择受支持的选框比例。");
    const label = regionLabel(++nextRegion);
    regionTasks.push({
      job, name, count, cachePath, prompt, label, placed: 0, phase: "waiting",
      preview: "data:image/jpeg;base64," + job.reference,
      request: { baseUrl:url, model:id, protocol, key, prompt, size, transparent, ratio:job.ratio,
        reference:job.reference, referenceImages:references }
    });
    delete job.reference;
    ratio = job.ratio;
    renderChoices();
    status("区域 " + label + " 已入队。");
    pumpQueue();
  } catch (error) { status(error.message, true); }
  finally { setBusy(false); }
}


function editorField(label, value) {
  const wrapper = document.createElement("label");
  wrapper.className = "model-field";
  const hint = document.createElement("span");
  hint.className = "field-hint";
  hint.textContent = label;
  wrapper.appendChild(hint);
  const field = document.createElement("input");
  field.type = "text";
  field.setAttribute("aria-label", label);
  field.value = value;
  wrapper.appendChild(field);
  return wrapper;
}

function addEditor(item = { name: "", id: "", sizes: ["自适应"], protocol: "auto" }) {
  const row = document.createElement("div");
  row.className = "model-editor";
  const fields = document.createElement("div");
  fields.className = "model-fields";
  fields.appendChild(editorField("模型 ID", item.id));
  fields.appendChild(editorField("显示名称", item.name === item.id ? "" : item.name));
  row.appendChild(fields);
  const protocolLabel = document.createElement("label");
  protocolLabel.className = "model-protocol";
  const caption = document.createElement("span");
  caption.className = "field-hint";
  caption.textContent = "图生图接口";
  protocolLabel.appendChild(caption);
  const nativeDropdown = typeof byId("settings").uxpShowModal === "function";
  const protocol = document.createElement(nativeDropdown ? "sp-dropdown" : "select");
  protocol.className = "protocol-picker";
  protocol.setAttribute("aria-label", "图生图接口");
  const options = nativeDropdown ? document.createElement("sp-menu") : protocol;
  if (nativeDropdown) {
    options.setAttribute("slot", "options");
    protocol.appendChild(options);
  }
  const initial = item.protocol || "auto";
  for (const [value, title] of Object.entries(PROTOCOLS)) {
    const option = document.createElement(nativeDropdown ? "sp-menu-item" : "option");
    option.setAttribute("value", value);
    option.textContent = title;
    if (value === initial) option.setAttribute("selected", "selected");
    options.appendChild(option);
  }
  protocolLabel.appendChild(protocol);
  const protocolHint = document.createElement("span");
  protocolHint.className = "field-hint protocol-hint";
  protocolLabel.appendChild(protocolHint);
  row.appendChild(protocolLabel);

  const remove = document.createElement("sp-button");
  remove.setAttribute("variant", "secondary");
  remove.setAttribute("quiet", "");
  remove.textContent = "删除";
  remove.addEventListener("click", () => row.remove());
  const sizeOptions = document.createElement("div");
  sizeOptions.className = "model-sizes";
  for (const size of SIZES) {
    const option = document.createElement("div");
    option.className = "model-size-option";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.setAttribute("data-size", size);
    box.setAttribute("aria-label", size);
    box.checked = item.sizes.includes(size);
    const label = document.createElement("div");
    label.className = "size-caption";
    label.textContent = size;
    label.addEventListener("click", () => { box.checked = !box.checked; });
    option.appendChild(box);
    option.appendChild(label);
    sizeOptions.appendChild(option);
  }
  sizeOptions.appendChild(remove);
  row.appendChild(sizeOptions);
  byId("settings-models").appendChild(row);
  if (!nativeDropdown) protocol.value = initial;
  protocol.setAttribute("data-protocol", initial);
  protocolHint.textContent = PROTOCOL_HINTS[initial];
  const updateHint = () => {
    const value = nativeDropdown ? Object.keys(PROTOCOLS)[protocol.selectedIndex] : protocol.value;
    if (!value) return;
    protocol.setAttribute("data-protocol", value);
    protocolHint.textContent = PROTOCOL_HINTS[value];
  };
  protocol.addEventListener("change", updateHint);
  return row;
}

function showCacheNote(temporaryPath) {
  byId("cache-note").textContent = fieldText(byId("cache-path")).trim()
    ? "生成原图会保留在此目录，可手动清理。"
    : `默认使用临时目录，贴回后自动清理。${temporaryPath ? " " + temporaryPath : ""}`;
}

let editedKeySite = null;
let keyEditRevision = 0;
let keyEdited = false;
let keyVisible = false;

function keyField() {
  return byId(keyVisible ? "api-key-visible" : "api-key");
}

function showKey(visible) {
  const previous = keyField();
  const value = fieldText(previous);
  keyVisible = visible;
  previous.value = "";
  byId("api-key").classList.toggle("is-hidden", visible);
  byId("api-key-visible").classList.toggle("is-hidden", !visible);
  keyField().value = value;
  const toggle = byId("key-toggle");
  const label = visible ? "隐藏 API Key" : "显示 API Key";
  toggle.setAttribute("aria-pressed", String(visible));
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
  byId("key-eye").src = visible ? "icons/eye-off.png" : "icons/eye.png";
}

function clearKeyEditor() {
  ++keyEditRevision;
  keyField().value = "";
  showKey(false);
  keyEdited = false;
  editedKeySite = null;
}

async function loadSiteKey() {
  let site = "";
  try { site = apiBase(fieldText(byId("api-url"))); } catch (_) { /* URL is being edited. */ }
  if (site === editedKeySite) return;
  clearKeyEditor();
  editedKeySite = site;
  const revision = keyEditRevision;
  byId("key-status").textContent = "";
  if (!site) return;
  try {
    const key = await readKey(site);
    if (revision !== keyEditRevision) return;
    keyField().value = key;
    byId("key-status").textContent = key ? "已保存此站点的 API Key。" : "填写此站点提供的 API Key。";
  } catch (error) {
    if (revision === keyEditRevision) byId("key-status").textContent = error.message;
  }
}

async function openSettings() {
  if (busy) return;
  showMenu(null);
  byId("api-url").value = settings.url;
  clearKeyEditor();
  byId("cache-path").value = settings.cachePath || "";
  byId("settings-error").textContent = "";
  showCacheNote();
  try {
    const temporary = await cacheFolder("");
    byId("cache-path").placeholder = temporary.nativePath;
    showCacheNote(temporary.nativePath);
  } catch (_) { /* The default label is sufficient if storage is unavailable. */ }
  await loadSiteKey();
  byId("settings-models").innerHTML = "";
  for (const item of settings.models) addEditor(item);
  const dialog = byId("settings");
  try {
    const options = { title: "快捷改图设置", resize: "both", size: { width: 485, height: 730 } };
    if (typeof dialog.uxpShowModal === "function") await dialog.uxpShowModal(options);
    else dialog.showModal();
  } catch (error) {
    status(error.message, true);
  } finally {
    if (!dialog.open) clearKeyEditor();
  }
}

async function commitSettings() {
  const save = byId("save-settings");
  save.disabled = true;
  try {
    const url = fieldText(byId("api-url")).trim().replace(/\/+$/, "");
    const site = apiBase(url);
    if (site !== editedKeySite) await loadSiteKey();
    const key = fieldText(keyField()).trim();
    const path = fieldText(byId("cache-path")).trim().replace(/^"(.+)"$/, "$1");
    if (key && !/^[!-~]+$/.test(key)) throw new Error("API Key 中有空格或无效字符，请重新复制。");
    const models = Array.from(byId("settings-models").children).map(row => {
      const [id, label] = Array.from(row.querySelectorAll(".model-field input")).map(field => fieldText(field).trim());
      const name = label || id;
      const sizes = Array.from(row.querySelectorAll('input[type="checkbox"]'))
        .filter(box => box.checked).map(box => box.getAttribute("data-size"));
      if (!id || /[\s?#\\\x00-\x1f]/.test(id)) throw new Error("请填写服务商提供的模型 ID。");
      if (!sizes.length) throw new Error(`请至少为「${name}」勾选一个分辨率档位。`);
      const protocol = row.querySelector(".protocol-picker").getAttribute("data-protocol");
      if (!Object.prototype.hasOwnProperty.call(PROTOCOLS, protocol)) {
        throw new Error(`请为「${name}」选择与服务商文档匹配的图生图接口。`);
      }
      return { name, id, sizes, protocol };
    });
    if (!models.length) throw new Error("请至少保留一个模型。");
    if (new Set(models.map(item => item.id)).size !== models.length) throw new Error("模型 ID 不能重复。");
    const folder = path ? await cacheFolder(path) : null;
    if (keyEdited || (key && key !== await readKey(url))) {
      try {
        if (key) await storage.secureStorage.setItem(keySlot(url), key);
        else if (await readKey(url)) await storage.secureStorage.removeItem(keySlot(url));
        if (await readKey(url) !== key) throw new Error("Token verification failed");
      } catch (_) {
        throw new Error("API Key 未能写入本机安全存储。请重试。");
      }
    }
    const selected = models.find(item => item.id === settings.selectedModel) || models[0];
    saveSettings({ url, cachePath: folder?.nativePath || path, models,
      selectedModel: selected.id, size: preferredSize(selected, settings.size), count: settings.count, transparent: settings.transparent === true });
    byId("settings").close();
    renderChoices();
    status(key ? "设置和 API Key 已保存。" : "设置已保存。");
  } catch (error) {
    byId("settings-error").textContent = error.message;
  } finally {
    save.disabled = false;
  }
}

for (const menu of menus) {
  byId(menu + "-button").addEventListener("click", () => {
    if (!busy) showMenu(openMenu === menu ? null : menu);
  });
}
document.addEventListener("click", event => {
  if (!openMenu) return;
  if (menus.some(menu => byId(menu + "-button").contains(event.target))) return;
  if (!byId(openMenu + "-options").contains(event.target)) showMenu(null);
});
byId("prompt-readback").addEventListener("click", () => {
  showMenu(null);
  byId("prompt").focus();
});
document.addEventListener("keydown", event => {
  if ((event.key === " " || event.key === "Enter") && event.target.getAttribute?.("role") === "button") {
    event.preventDefault();
    event.target.click();
    return;
  }
  if (event.key !== "Escape" || !openMenu) return;
  byId(openMenu + "-button").focus();
  showMenu(null);
});
byId("send").addEventListener("click", () => send());
byId("queue-toggle").addEventListener("click", () => {
  queueExpanded = !queueExpanded;
  byId("queue-toggle").setAttribute("aria-expanded", String(queueExpanded));
  byId("queue-detail").classList.toggle("is-hidden", !queueExpanded);
  if (queueExpanded) renderQueueDetail();
});
if (typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", event => {
    if (regionTasks.some(t => t.phase !== "done" && (t.request || t.file || t.image))) {
      event.preventDefault();
      event.returnValue = "还有未完成的区域任务，退出将中断队列。";
    }
  });
}
byId("add-reference").addEventListener("click", chooseReferenceImages);
byId("transparent-background").addEventListener("change", () => {
  saveSettings({ ...settings, transparent: byId("transparent-background").checked });
});
byId("paste-reference").addEventListener("click", () => { void pasteReferenceImages(); });
byId("settings-button").addEventListener("click", openSettings);
byId("settings").addEventListener("close", clearKeyEditor);
byId("key-toggle").addEventListener("click", () => showKey(!keyVisible));
for (const event of ["input", "change"]) byId("api-url").addEventListener(event, loadSiteKey);
for (const id of ["api-key", "api-key-visible"]) {
  byId(id).addEventListener("input", () => {
    ++keyEditRevision;
    keyEdited = true;
    byId("key-status").textContent = "";
  });
}
byId("close-settings").addEventListener("click", () => byId("settings").close());
byId("save-settings").addEventListener("click", commitSettings);
byId("add-model").addEventListener("click", () => {
  const row = addEditor();
  row.querySelector(".model-field input").focus();
});
let pasteFallback;
byId("prompt").addEventListener("input", () => {
  clearTimeout(pasteFallback);
  if (fieldText(byId("prompt")).trim()) clearNotice("prompt");
  else renderStatus();
});
byId("prompt").addEventListener("paste", event => {
  clearTimeout(pasteFallback);
  if (busy) return;
  const data = event.clipboardData;
  const types = Array.from(data?.types || []);
  const image = data?.files?.length || types.some(t => /^image\//i.test(t)) ||
    Array.from(data?.items || []).some(item => item.kind === "file");
  if (image) {
    event.preventDefault();
    void pasteReferenceImages(event);
  } else if (!types.length && !data?.getData?.("text/plain")) {
    scheduleImagePaste();
  }
});
function scheduleImagePaste() {
  clearTimeout(pasteFallback);
  const initialText = fieldText(byId("prompt"));
  pasteFallback = setTimeout(() => {
    if (fieldText(byId("prompt")) === initialText) void pasteReferenceImages(undefined, true);
  }, 160);
}
byId("prompt").addEventListener("keydown", event => {
  if (!(event.ctrlKey || event.metaKey) || (event.key?.toLowerCase() !== "v" && event.code !== "KeyV")) return;
  if (busy || event.repeat) return;
  // Some UXP text fields receive the key but never dispatch a paste event.
  scheduleImagePaste();
});
byId("cache-path").addEventListener("input", () => showCacheNote(byId("cache-path").placeholder));
byId("browse-cache").addEventListener("click", async () => {
  try {
    const folder = await storage.localFileSystem.getFolder();
    if (folder) {
      byId("cache-path").value = folder.nativePath;
      showCacheNote();
    }
  } catch (_) {
    byId("settings-error").textContent = "无法打开文件夹选择窗口。你也可以直接填写目录。";
  }
});
byId("prompt").addEventListener("keydown", event => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    send();
  }
});

readSettings();
renderChoices();
renderStatus();
if (typeof ResizeObserver === "function") {
  new ResizeObserver(positionMenu).observe(byId("panel-body"));
} else if (typeof window.addEventListener === "function") {
  window.addEventListener("resize", positionMenu);
}
