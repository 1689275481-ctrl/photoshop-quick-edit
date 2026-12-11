const DEFAULT_URL = "https://ai.comfly.org";
const DEFAULT_MODEL = {
  name: "Nano Banana 2.1 · 2K",
  id: "gemini-nano-banana-2.1-2k",
  sizes: ["自适应", "2K"], protocol: "gemini"
};
const RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9"];
const SIZES = ["自适应", "1K", "1.5K", "2K", "4K"];
const PROTOCOLS = {
  auto: "自动识别（推荐）",
  gemini: "Gemini · generateContent",
  edits: "OpenAI · Images Edits（文件上传）",
  generations: "兼容 Images Generations（JSON 原图）",
  seedream: "Seedream · Images Generations",
  chat: "OpenAI · Chat Completions",
  openrouter: "OpenRouter · Chat 图片输出",
  responses: "OpenAI · Responses 图像工具",
  bfl: "Comfly · FLUX（BFL 原生格式）",
  dashscope: "百炼 · 通义图像编辑（多模态）",
  visionary: "VISIONARY · 图片任务",
  asyncEdits: "Comfly · Images Edits 异步",
  asyncGenerations: "Comfly · Images Generations 异步"
};

const PROTOCOL_HINTS = {
  auto: "根据 API 地址、服务商公布的接口和模型 ID 匹配图像编辑协议。",
  gemini: "generateContent · 图片放在 contents[].parts[].inlineData。",
  edits: "/v1/images/edits · multipart/form-data 上传原图。",
  generations: "/v1/images/generations · 适用于接受 image 数组的图生图服务。",
  seedream: "/v1/images/generations · Seedream 的尺寸与多图格式。",
  chat: "/v1/chat/completions · 用 image_url 传图，模型须支持输出图片。",
  openrouter: "/v1/chat/completions · 使用 modalities、image_config 和 message.images。",
  responses: "/v1/responses · 模型 ID 填可调用 image_generation 工具的主模型。",
  bfl: "/bfl/v1/{模型 ID} · Comfly 的 FLUX Kontext 与 FLUX.2 编辑任务。",
  dashscope: "/api/v1/services/aigc/multimodal-generation/generation · 百炼同步多模态图像编辑。",
  visionary: "/v1/images/generations · 用 images 传图，按任务 ID 查询结果。",
  asyncEdits: "/v1/images/edits?async=true · 上传文件后按任务 ID 查询。",
  asyncGenerations: "/v1/images/generations?async=true · 传入 image 数组后按任务 ID 查询。"
};

const MODEL_PRESETS = [
  DEFAULT_MODEL,
  { id: "gpt-image-2.5-sunburst-2k", name: "GPT Image 2.5 Sunburst", sizes: ["2K"], protocol: "edits" },
  { id: "seedream-v5.5", name: "Seedream 5.5", sizes: ["1K", "1.5K", "2K"], protocol: "seedream" },
  { id: "gemini-nano-banana-3", name: "Nano Banana 3", sizes: ["自适应", "1K", "2K", "4K"], protocol: "gemini" }
];

function modelPreset(id) {
  return MODEL_PRESETS.find(item => item.id === id.toLowerCase());
}

function isBanana3(id, name = "") {
  return /(?:banana|香蕉)[\s_.-]*3(?![\d]|[.]\d)/i.test(id + " " + name);
}

const visionaryModels = new Map([
  [DEFAULT_MODEL.id, "nano-banana-2.1"],
  ["gpt-image-2.5-sunburst-2k", "gpt-image-2.5-sunburst"],
  ["seedream-v5.5", "seedream-5.5"]
]);

const endpointTypes = {
  "/v1/images/edits": "edits", "/v1/images/generations": "generations",
  "/v1/chat/completions": "chat", "/v1/responses": "responses",
  "/api/v1/services/aigc/multimodal-generation/generation": "dashscope"
};

function apiAddress(value) {
  const url = value.trim().replace(/\/+$/, "");
  const match = /^(https:\/\/[a-z0-9.-]+(?::\d+)?)(\/[^?#]*)?(\?async=true)?$/i.exec(url);
  if (!match) throw new Error("请输入服务商的 HTTPS API 地址，可使用基础地址或完整接口地址。");
  const origin = match[1].toLowerCase();
  const path = match[2] || "";
  const geminiPath = path.match(/\/v1(beta)?\/models\/[a-z0-9._%-]+:generateContent$/i)?.[0];
  const route = geminiPath || Object.keys(endpointTypes).find(p => path.endsWith(p));
  let protocol = geminiPath ? "gemini" : endpointTypes[route];
  if (match[3]) {
    if (protocol !== "edits" && protocol !== "generations") throw new Error("此地址不支持 async 参数。");
    protocol = protocol === "edits" ? "asyncEdits" : "asyncGenerations";
  }
  const prefix = route ? path.slice(0, -route.length) : path.replace(/\/v1(?:beta)?$/, "");
  if (!/^(?:\/[a-z0-9._~-]+)*$/i.test(prefix) || prefix.split("/").some(p => p === "." || p === "..")) {
    throw new Error("API 地址中含有无效路径，请复制服务商的基础地址。");
  }
  return { base: origin + prefix, protocol, origin, geminiVersion: geminiPath?.startsWith("/v1/") ? "v1" : "v1beta" };
}

function apiBase(value) { return apiAddress(value).base; }

function modelProtocol(model) {
  const name = model.toLowerCase().split("/").pop();
  if (/seedream/.test(name)) return "seedream";
  if (/gemini|nano[-_. ]?banana/.test(name)) return "gemini";
  return modelPreset(model)?.protocol || "edits";
}

// Only read metadata from the configured service. Generation is submitted once.
let metadataCache;
function relayMetadata(base, key, path, authenticated) {
  if (metadataCache?.base !== base || metadataCache.key !== key || Date.now() >= metadataCache.expires) {
    metadataCache = { base, key, expires: Date.now() + 60000, requests: new Map() };
  }
  const requests = metadataCache.requests;
  if (!requests.has(path)) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => { controller?.abort(); resolve(null); }, 2500);
    });
    const options = { method: "GET", redirect: "error", headers: { Accept: "application/json" } };
    if (controller) options.signal = controller.signal;
    if (authenticated) options.headers.Authorization = "Bearer " + key;
    const read = fetch(base + path, options).then(r => r.ok ? r.json() : null).catch(() => null);
    requests.set(path, Promise.race([read, timeout]).finally(() => clearTimeout(timer)));
  }
  return requests.get(path);
}

function chooseAdvertised(types, preferred) {
  const aliases = {
    openai: "chat", "openai-image": "edits", "images/edits": "edits", "images/generations": "generations",
    "openai-response": "responses", "openai-responses": "responses", "chat/completions": "chat",
    "image-edit": "edits", "image-edits": "edits", "openai-image-edits": "edits",
    "image-generation": "generations", "openai-image-generation": "generations"
  };
  const supported = new Set(types.map(type => {
    const value = typeof type === "string" ? type.toLowerCase() : "";
    return endpointTypes[value] || endpointTypes["/v1" + value] || aliases[value] || value;
  }));
  if (supported.has(preferred)) return preferred;
  if (preferred === "seedream" && supported.has("generations")) return "seedream";
  return ["edits", "gemini", "generations", "openrouter", "chat", "responses", "dashscope"].find(p => supported.has(p));
}

function schemaProperties(spec, schema, depth = 0) {
  if (!schema || depth > 6) return {};
  if (schema.$ref?.startsWith("#/components/schemas/")) {
    return schemaProperties(spec, spec.components?.schemas?.[schema.$ref.slice(21)], depth + 1);
  }
  return Object.assign({}, ...(schema.allOf || []).map(part => schemaProperties(spec, part, depth + 1)), schema.properties);
}

async function autoProtocol(address, model, key) {
  const preferred = modelProtocol(model);
  if (address.origin === "https://api.visionary.beer" && (!address.protocol || ["edits","generations"].includes(address.protocol))) return "visionary";
  if (address.origin === "https://openrouter.ai" && (!address.protocol || address.protocol === "chat")) return "openrouter";
  if (address.protocol) return address.protocol === "generations" && preferred === "seedream" ? "seedream" : address.protocol;
  if (address.origin === "https://generativelanguage.googleapis.com") return "gemini";
  if (address.origin === "https://api.openai.com") return /^gpt-image-/i.test(model) ? "edits" : "responses";
  if (address.base === DEFAULT_URL && modelPreset(model)) return preferred;
  const catalog = await relayMetadata(address.base, key, "/v1/models", true);
  const entry = Array.isArray(catalog?.data) && catalog.data.find(m => m?.id === model);
  const types = entry?.supported_endpoint_types || entry?.endpoint_types;
  const declared = Array.isArray(types) && chooseAdvertised(types, preferred);
  if (declared) return declared;
  const spec = await relayMetadata(address.base, key, "/openapi.json", false);
  const routes = Object.entries(spec?.paths || {});
  const paths = [];
  for (const [p, route] of routes) {
    if (!route?.post) continue;
    if (/(?:^|\/)images\/generations$/.test(p)) {
      const schema = route.post.requestBody?.content?.["application/json"]?.schema;
      const fields = schemaProperties(spec, schema);
      if (fields.images && fields.resolution && routes.some(([name, op]) => /\/tasks\/\{[^/]+\}$/.test(name) && op?.get)) return "visionary";
      // A text-to-image endpoint cannot carry the Photoshop crop.
      if (Object.keys(fields).length && !fields.image) continue;
    }
    paths.push(/\/models\/[^/]+:generateContent$/.test(p) ? "gemini" : p);
  }
  return chooseAdvertised(paths, preferred) || preferred;
}

function imageBytes(base64) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const clean = base64.replace(/\s/g, "").replace(/=+$/, "");
  if (!clean || clean.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(clean)) {
    throw new Error("API 返回了无效的图片数据。");
  }
  const bytes = new Uint8Array(Math.floor(clean.length * 6 / 8));
  let value = 0;
  let bits = 0;
  let index = 0;
  for (const character of clean) {
    value = (value << 6) | alphabet.indexOf(character);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[index++] = (value >> bits) & 255;
    }
  }
  return bytes;
}

function imageInfo(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(12) === 0x49484452) {
    return { extension: "png", width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes.length >= 4 && view.getUint16(0) === 0xffd8) {
    const frameMarkers = [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf];
    let i = 2;
    while (i + 4 <= bytes.length && bytes[i] === 255) {
      const marker = bytes[i + 1];
      if (marker === 255) { i++; continue; }
      if (marker === 0xda || marker === 0xd9) break;
      const length = view.getUint16(i + 2);
      if (length < 2 || i + 2 + length > bytes.length) break;
      if (frameMarkers.includes(marker) && length >= 7) {
        return { extension: "jpg", width: view.getUint16(i + 7), height: view.getUint16(i + 5) };
      }
      i += 2 + length;
    }
  }
  if (bytes.length >= 30 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250) {
    const chunk = view.getUint32(12);
    if (chunk === 0x56503858) {
      return {
        extension: "webp",
        width: 1 + bytes[24] + 256 * bytes[25] + 65536 * bytes[26],
        height: 1 + bytes[27] + 256 * bytes[28] + 65536 * bytes[29]
      };
    }
    if (chunk === 0x5650384c && bytes[20] === 0x2f) {
      const dimensions = view.getUint32(21, true);
      return { extension: "webp", width: 1 + (dimensions & 0x3fff), height: 1 + ((dimensions >>> 14) & 0x3fff) };
    }
    if (chunk === 0x56503820 && bytes[23] === 0x9d && view.getUint16(24) === 0x012a) {
      return {
        extension: "webp",
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff
      };
    }
  }
  throw new Error("无法读取生成图的尺寸。接口应返回 PNG、JPEG 或 WebP 图片。");
}

function returnedImageLink(parts, baseUrl) {
  const origin = /^https:\/\/[^/]+/i.exec(apiBase(baseUrl))[0].toLowerCase();
  const allowed = new Set([origin]);
  if (origin === DEFAULT_URL) allowed.add("https://webstatic.aiproxy.vip");
  for (const part of parts) {
    // Comfly can return a Markdown image instead of Gemini inlineData.
    for (const match of part.matchAll(/!\[[^\]\r\n]*\]\((https:\/\/[^\s<>()]+)\)/gi)) {
      const host = /^https:\/\/[^/?#]+/i.exec(match[1])?.[0].toLowerCase();
      if (allowed.has(host)) return match[1];
    }
  }
  return null;
}

async function downloadResult(url, signal) {
  let response;
  try {
    response = await fetch(url, { method: "GET", ...(signal ? { signal } : {}) });
  } catch (_) {
    throw new Error("图片已生成，但无法连接图片服务器。");
  }
  if (!response.ok) throw new Error(`图片已生成，但下载失败（HTTP ${response.status}）。`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { bytes, ...imageInfo(bytes) };
}

async function requestImage(endpoint, key, body, contentType, signal, googleKey = false) {
  let response;
  try {
    const headers = googleKey ? { "x-goog-api-key": key } : { Authorization: `Bearer ${key}` };
    if (contentType) headers["Content-Type"] = contentType;
    response = await fetch(endpoint, {
      method: body === undefined ? "GET" : "POST",
      headers,
      ...(signal ? { signal } : {}),
      ...(body === undefined ? {} : { body })
    });
  } catch (_) {
    if (signal?.aborted) throw new Error("等待生成超时。请先确认服务商是否已受理，再决定是否重试。");
    throw new Error("无法连接 API。请检查网络和设置里的 API 地址。");
  }
  let result;
  try { result = await response.json(); } catch (_) { /* An error response can contain plain text. */ }
  if (!response.ok || result?.error) {
    const message = String((typeof result?.error === "string" ? result.error : result?.error?.message) || result?.message || "");
    const detail = (key ? message.split(key).join("••••") : message).slice(0, 240);
    const error = new Error(`API 请求失败（HTTP ${response.status}）${detail ? "｜" + detail : ""}`);
    error.status = response.status;
    error.endpoint = endpoint;
    error.serverMessage = detail;
    throw error;
  }
  return result;
}

function pixelSize(ratio, size, protocol) {
  const [x, y] = ratio.split(":").map(Number);
  const target = { "1K": 1024, "1.5K": 1536, "2K": 2048, "4K": 3840 }[size] || 2048;
  const longest = Math.max(x, y);
  const seedream = protocol === "seedream";
  const step = seedream ? 2 : 16;
  const minArea = seedream ? 1024 * 1024 : 655360;
  const maxArea = seedream ? 2048 * 2048 : 8294400;
  const min = Math.ceil(Math.sqrt(minArea / (x * y)) / step);
  const max = Math.floor(Math.min(Math.sqrt(maxArea / (x * y)), (seedream ? 4096 : 3840) / longest) / step);
  const ideal = seedream ? target / Math.sqrt(x * y) : target / longest;
  const factor = Math.min(max, Math.max(min, Math.round(ideal / step))) * step;
  return `${x * factor}x${y * factor}`;
}

function multipartImageBody(fields, images) {
  const boundary = "quick-edit-" + Math.random().toString(36).slice(2) + Date.now();
  const chunks = [];
  function addText(value) {
    const binary = encodeURIComponent(value).replace(/%([0-9a-f]{2})/gi, (_, byte) => String.fromCharCode(parseInt(byte, 16)));
    chunks.push(Uint8Array.from(binary, character => character.charCodeAt(0)));
  }
  for (const [name, value] of Object.entries(fields)) {
    addText(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  }
  const extensions = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
  const field = images.length === 1 ? "image" : "image[]";
  images.forEach(({ mimeType, data }, index) => {
    addText(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="reference-${index + 1}.${extensions[mimeType]}"\r\nContent-Type: ${mimeType}\r\n\r\n`);
    chunks.push(imageBytes(data));
    addText("\r\n");
  });
  addText(`--${boundary}--\r\n`);
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let position = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, position);
    position += chunk.length;
  }
  return { body: bytes.buffer, type: `multipart/form-data; boundary=${boundary}` };
}

async function generateOpenAI({ baseUrl, key, model, prompt, ratio, size, images, protocol, signal, transparent }) {
  const fields = { model, prompt, size: pixelSize(ratio, size, protocol) };
  if (transparent && ["edits","generations","asyncEdits","asyncGenerations"].includes(protocol)) {
    fields.background = "transparent";
    fields.output_format = "png";
  }
  const isEdits = protocol === "edits" || protocol === "asyncEdits";
  const asynchronous = protocol === "asyncEdits" || protocol === "asyncGenerations";
  if (protocol === "seedream" && images.length > 10) throw new Error("Seedream 最多接收 10 张输入图，含选框原图。请移除一张参考图。");
  if (size === "自适应" && protocol !== "seedream") {
    delete fields.size;
    fields.prompt += `\n请按 ${ratio} 比例输出。`;
  }
  const payload = isEdits
    ? multipartImageBody(fields, images)
    : {
      body: JSON.stringify({ ...fields,
        image: images.map(imageDataUrl),
        ...(protocol === "seedream" ? { response_format: "b64_json", output_format: "png" } : {})
      }),
      type: "application/json"
    };
  const endpoint = `${baseUrl}/v1/images/${isEdits ? "edits" : "generations"}${asynchronous ? "?async=true" : ""}`;
  let result = await requestImage(endpoint, key, payload.body, payload.type, signal);
  if (asynchronous && !Array.isArray(result?.data)) {
    result = await pollImageTask(result, baseUrl, key, signal);
  }
  const entries = Array.isArray(result?.data) ? result.data : [];
  const image = entries.find(item => item?.b64_json || item?.url);
  if (image?.b64_json) {
    const bytes = imageBytes(image.b64_json);
    return { bytes, ...imageInfo(bytes) };
  }
  // A temporary CDN URL can be returned even if the request asked for base64.
  // Download it without forwarding the service key.
  if (typeof image?.url === "string" && /^https:\/\/[^\s/@?#]+(?:[/?#]|$)/i.test(image.url)) {
    return downloadResult(image.url, signal);
  }
  throw new Error("接口未返回图片。请核对该模型支持的图生图接口与令牌分组。");
}

async function pollImageTask(submission, baseUrl, key, signal) {
  const id = typeof submission?.data === "string" ? submission.data : submission?.data?.task_id || submission?.task_id;
  if (!id || typeof id !== "string") throw new Error("中转站未返回任务 ID。请检查模型分组是否支持异步接口。");
  const url = baseUrl + "/v1/images/tasks/" + encodeURIComponent(id);
  const deadline = Date.now() + 235000;
  while (Date.now() < deadline && !signal?.aborted) {
    const result = await requestImage(url, key, undefined, undefined, signal);
    const task = result?.data;
    if (task?.status === "SUCCESS") return task.data;
    if (task?.status === "FAILURE" || task?.status === "FAILED") {
      const reason = String(task.fail_reason || "服务商未提供原因").split(key).join("••••");
      throw new Error(`生成任务 ${id} 失败。${reason.slice(0, 180)}`);
    }
    if (!["NOT_START", "SUBMITTED", "QUEUED", "PENDING", "IN_PROGRESS"].includes(task?.status)) {
      throw new Error(`无法查询任务 ${id}，请在服务商后台查看。`);
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error(`等待超时，请在服务商后台查看任务 ${id}。`);
}

function imageDataUrl({ mimeType, data }) {
  return `data:${mimeType};base64,${data}`;
}

async function decodeImageSource(value, signal) {
  if (typeof value !== "string") return null;
  const match = /^data:image\/(?:png|jpe?g|webp);base64,([\s\S]+)$/i.exec(value);
  if (match) {
    const bytes = imageBytes(match[1]);
    return { bytes, ...imageInfo(bytes) };
  }
  if (/^https:\/\/[^\s/@?#]+(?:[/?#][^\s]*)?$/i.test(value)) return downloadResult(value, signal);
  return null;
}

async function generateVisionary({ baseUrl, key, model, prompt, ratio, size, images, signal }) {
  const id = baseUrl.toLowerCase() === "https://api.visionary.beer" ? visionaryModels.get(model) || model : model;
  if ((id === "nano-banana-2.1" || id === "seedream-5.5") && images.length > 9) {
    throw new Error("该模型最多接收 9 张图，含选框原图。");
  }
  if (id === "seedream-5.5" && !["自适应", "1K", "2K"].includes(size)) {
    throw new Error("VISIONARY 的 Seedream 5.5 支持 1K 或 2K，请更换分辨率。");
  }
  const body = { model: id, prompt, size: ratio, images: images.map(imageDataUrl) };
  if (size !== "自适应") body.resolution = size;
  const submitted = await requestImage(baseUrl + "/v1/images/generations", key, JSON.stringify(body), "application/json", signal);
  const job = submitted?.data?.[0];
  const taskId = job?.task_id;
  if (typeof taskId !== "string" || !taskId) throw new Error("VISIONARY 未返回任务 ID，请核对模型及接口。");
  const endpoint = baseUrl + "/v1/tasks/" + encodeURIComponent(taskId);
  const deadline = Date.now() + 230000;
  let retryAfter = job.retry_after;
  while (!signal?.aborted && Date.now() < deadline) {
    const delay = Math.max(2, Number(retryAfter) || 3) * 1000;
    if (Date.now() + delay >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, delay));
    if (signal?.aborted) break;
    const result = await requestImage(endpoint, key, undefined, undefined, signal);
    const task = result?.data;
    if (task?.status === "completed") {
      const image = await decodeImageSource(task.result?.images?.[0]?.url?.[0], signal);
      if (image) return image;
      throw new Error(`VISIONARY 任务 ${taskId} 已完成，但没有可读取的结果图片。`);
    }
    if (!task?.status || ["failed", "cancelled", "canceled", "attention_required"].includes(task.status)) {
      const error = typeof task?.error === "string" ? task.error : task?.error?.message;
      const reason = String(error || task?.status || "查询结果缺少状态");
      throw new Error(`VISIONARY 任务 ${taskId}：${(key ? reason.split(key).join("••••") : reason).slice(0, 180)}`);
    }
    retryAfter = task.retry_after;
  }
  throw new Error(`等待超时，请在 VISIONARY 后台查看任务 ${taskId}。`);
}

async function generateChatImage({ baseUrl, key, model, prompt, ratio, size, images, protocol, signal }) {
  const openrouter = protocol === "openrouter";
  const text = openrouter ? prompt : `${prompt}\n请输出 ${ratio} 比例的图片${size === "自适应" ? "" : "，目标分辨率 " + size}。`;
  const content = [{ type: "text", text }, ...images.map(image => ({ type: "image_url", image_url: { url: imageDataUrl(image) } }))];
  const body = { model, stream: false, messages: [{ role: "user", content }] };
  if (openrouter) {
    body.modalities = ["image", "text"];
    body.image_config = { aspect_ratio: ratio };
    if (size !== "自适应") body.image_config.image_size = size;
  }
  const result = await requestImage(baseUrl + "/v1/chat/completions", key, JSON.stringify(body), "application/json", signal);
  for (const choice of result?.choices || []) {
    const message = choice.message;
    const parts = Array.isArray(message?.content) ? message.content : [{ text: message?.content }];
    for (const part of [...(message?.images || []), ...parts]) {
      const source = part?.image_url?.url || part?.image_url || part?.url;
      const structured = await decodeImageSource(source, signal);
      if (structured) return structured;
      if (typeof part?.text !== "string") continue;
      const markdown = /!\[[^\]\r\n]*\]\(([^\s<>]+?)\)(?:\s|$)/.exec(part.text);
      const output = await decodeImageSource(markdown?.[1] || part.text.trim(), signal);
      if (output) return output;
    }
  }
  throw new Error("聊天接口没有返回图片。请确认所选模型支持图片输出。");
}

async function generateResponseImage({ baseUrl, key, model, prompt, ratio, size, images, signal, transparent }) {
  const content = [{ type: "input_text", text: `${prompt}\n请输出比例为 ${ratio} 的图片${size === "自适应" ? "" : "，目标分辨率 " + size}。` },
    ...images.map(image => ({ type: "input_image", image_url: imageDataUrl(image) }))];
  const body = { model, input: [{ role: "user", content }], tools: [{ type: "image_generation" }],
    tool_choice: { type: "image_generation" } };
  if (transparent) Object.assign(body.tools[0], { background: "transparent", output_format: "png" });
  const result = await requestImage(baseUrl + "/v1/responses", key, JSON.stringify(body), "application/json", signal);
  const item = result?.output?.find(part => part.type === "image_generation_call" && typeof part.result === "string" && part.result);
  if (!item) throw new Error("Responses 未返回图像工具的生成结果。请核对主模型和工具权限。");
  const bytes = imageBytes(item.result);
  return { bytes, ...imageInfo(bytes) };
}

async function generateDashScope({ baseUrl, key, model, prompt, ratio, size, images, signal }) {
  const text = `${prompt}\n按 ${ratio} 比例输出。`;
  const content = [...images.map(image => ({ image: imageDataUrl(image) })), { text }];
  const parameters = {};
  if (size !== "自适应") parameters.size = pixelSize(ratio, size, "generations").replace("x", "*");
  const body = { model, input: { messages: [{ role: "user", content }] }, parameters };
  const result = await requestImage(baseUrl + "/api/v1/services/aigc/multimodal-generation/generation",
    key, JSON.stringify(body), "application/json", signal);
  for (const choice of result?.output?.choices || []) {
    for (const part of choice.message?.content || []) {
      const image = await decodeImageSource(part.image, signal);
      if (image) return image;
    }
  }
  throw new Error("百炼未返回图片。请确认模型支持同步多模态图像编辑。");
}

async function generateFlux({ baseUrl, key, model, prompt, ratio, size, images, signal }) {
  const kontext = /^flux-(?:1[.-])?kontext-/i.test(model);
  if (!kontext && !/^flux-2-/i.test(model)) throw new Error("该接口适用于 FLUX Kontext 或 FLUX.2 的编辑模型 ID。");
  if (images.length > (kontext ? 1 : 8)) throw new Error(kontext
    ? "Kontext 的原生接口只接受选框原图。请移除额外参考图。" : "此 FLUX 接口最多接受 8 张输入图，含选框原图。");
  const body = { prompt, input_image: images[0].data, output_format: "png" };
  images.slice(1).forEach((image, index) => { body["input_image_" + (index + 2)] = image.data; });
  if (kontext) body.aspect_ratio = ratio;
  else {
    const [w, h] = pixelSize(ratio, size, "generations").split("x").map(Number);
    body.width = w;
    body.height = h;
  }
  const endpoint = baseUrl.replace(/\/bfl$/, "") + "/bfl/v1";
  const submission = await requestImage(endpoint + "/" + encodeURIComponent(model), key, JSON.stringify(body), "application/json", signal);
  if (typeof submission?.id !== "string" || !submission.id) throw new Error("BFL 未返回任务 ID。");
  const url = endpoint + "/get_result?id=" + encodeURIComponent(submission.id);
  const deadline = Date.now() + 235000;
  while (Date.now() < deadline && !signal?.aborted) {
    const task = await requestImage(url, key, undefined, undefined, signal);
    if (task?.status === "Ready") {
      const image = await decodeImageSource(task.result?.sample, signal);
      if (image) return image;
      throw new Error("BFL 任务完成但缺少结果图片。");
    }
    if (!["Pending", "Processing"].includes(task?.status)) throw new Error("BFL 任务状态：" + String(task?.status || "未知"));
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error("等待超时，请在服务商后台查看任务 " + submission.id);
}

async function generate({ baseUrl, key, model, protocol = "auto", prompt, ratio, size, reference, referenceImages = [], signal, transparent = false }) {
  const address = apiAddress(baseUrl);
  baseUrl = address.base;
  const preset = modelPreset(model);
  let resolved = protocol === "auto" ? await autoProtocol(address, model, key) : protocol;
  if (baseUrl.toLowerCase() === "https://api.visionary.beer" && visionaryModels.has(model) &&
      (protocol === "auto" || protocol === preset?.protocol)) {
    resolved = "visionary";
  }
  if (!resolved || !Object.prototype.hasOwnProperty.call(PROTOCOLS, resolved)) {
    throw new Error(`请在设置中为「${model}」选择服务商支持的图生图接口。`);
  }
  if (resolved === "openrouter" && baseUrl === "https://openrouter.ai") baseUrl += "/api";
  if (signal?.aborted) throw new Error("请求已取消。");
  const images = [{ mimeType: "image/jpeg", data: reference }, ...referenceImages];
  if (transparent) prompt += "\n输出单独的主体素材，背景完全透明，保留主体边缘的半透明细节，以带 Alpha 通道的 PNG 交付。";
  if (referenceImages.length) {
    prompt = `第一张输入图是要修改的 Photoshop 选框原图。其余输入图依次为用户编号的参考图 1 至 ${referenceImages.length}。用户提及的图号均指参考图编号。请对选框原图应用以下修改：\n${prompt}`;
  }
  const adapters = {
    visionary: generateVisionary, gemini: generateGemini, chat: generateChatImage, openrouter: generateChatImage,
    responses: generateResponseImage, bfl: generateFlux, dashscope: generateDashScope
  };
  const adapter = adapters[resolved] || generateOpenAI;
  const input = { baseUrl, key, model, prompt, ratio, size, images, protocol: resolved, signal, address, transparent };
  try {
    try { return await adapter(input); }
    catch (e) {
      // Some relays reject optional native fields before accepting a generation task.
      const badField = /(?:unknown|unrecognized|unexpected|unsupported|not supported|not permitted|not allowed|不支持|未知|不允许)/i;
      const rejectedOption = [400,422].includes(e.status) && /background|output_format/i.test(e.serverMessage) && badField.test(e.serverMessage);
      if (!transparent || !rejectedOption || !["gemini","edits","generations","responses"].includes(resolved)) throw e;
      return await adapter({ ...input, transparent: false });
    }
  } catch (error) {
    if (protocol !== "auto") throw error;
    throw new Error(`${error.message}（自动选择：${PROTOCOLS[resolved]}）`);
  }
}

async function generateGemini({ baseUrl, key, model, prompt, ratio, size, images, signal, address, transparent }) {
  const imageConfig = { aspectRatio: ratio };
  if (transparent) imageConfig.background = "TRANSPARENT";
  if (size !== "自适应") imageConfig.imageSize = size;
  const endpoint = `${baseUrl}/${address.geminiVersion}/models/${encodeURIComponent(model.replace(/^models\//, ""))}:generateContent`;
  const result = await requestImage(endpoint, key, JSON.stringify({
    contents: [{ role: "user", parts: [...images.map(inlineData => ({ inlineData })), { text: prompt }] }],
    generationConfig: { responseModalities: ["IMAGE"], imageConfig }
  }), "application/json", signal, address.origin === "https://generativelanguage.googleapis.com");
  const replies = [];
  for (const candidate of result?.candidates || []) {
    for (const part of candidate.content?.parts || []) {
      if (part.thought) continue;
      const image = part.inlineData || part.inline_data;
      if (typeof image?.data === "string" && image.data) {
        const bytes = imageBytes(image.data);
        return { bytes, ...imageInfo(bytes) };
      }
      if (typeof part.text === "string") replies.push(part.text);
    }
  }
  const link = returnedImageLink(replies, baseUrl);
  if (link) return downloadResult(link, signal);
  const reason = result?.promptFeedback?.blockReason || result?.candidates?.[0]?.finishReason;
  const reply = replies.join(" ").replace(/\s+/g, " ").trim();
  const detail = (key ? reply.split(key).join("••••") : reply).slice(0, 220);
  const outcome = reason === "STOP" ? "请求已完成，但接口未返回图片" : "接口未返回图片";
  throw new Error(`${outcome}${reason ? "（" + reason + "）" : ""}。${detail ? "接口回复：" + detail : ""}`);
}

module.exports = { DEFAULT_URL, DEFAULT_MODEL, RATIOS, SIZES, PROTOCOLS, PROTOCOL_HINTS, MODEL_PRESETS, modelPreset, isBanana3, apiBase, generate };
