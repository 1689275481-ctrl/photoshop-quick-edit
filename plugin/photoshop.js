const { app, action, core, constants, imaging } = require("photoshop");
const { storage } = require("uxp");

const FRAME_NAME = "快捷改图 · 绿色选框 · ";
const MAX_CAPTURE_PIXELS = 32000000;
const sRGB = "sRGB IEC61966-2.1";
const px = value => ({ _unit: "pixelsUnit", _value: value });
const width = bounds => bounds.right - bounds.left;
const height = bounds => bounds.bottom - bounds.top;

async function play(command) {
  const [result] = await action.batchPlay([command], {});
  if (result?._obj === "error") throw new Error(result.message || "Photoshop 未能完成当前操作。");
  return result;
}

function getDocument() {
  if (!app.documents.length) throw new Error("请先打开一张 Photoshop 图像。");
  return app.activeDocument;
}

// Only host operations share this lane. Network requests run independently.
let modalTail = Promise.resolve();
let foregroundID = null;
const geometryVersions = new Map();

function modal(work, options) {
  // executeAsModal reconstructs exceptions and drops our recovery metadata.
  const next = modalTail.then(async () => {
    let originalError;
    try {
      return await core.executeAsModal(async context => {
        try { return await work(context); }
        catch (error) { originalError = error; throw error; }
      }, { ...options, timeOut: 3000 });
    } catch (error) { throw originalError || error; }
  });
  modalTail = next.catch(() => {});
  return next;
}

function inputDocument() {
  return foregroundID == null ? getDocument() : findDocument(foregroundID);
}

function findDocument(id) {
  const doc = Array.from(app.documents).find(item => item.id === id);
  if (!doc) throw targetError("原文档已关闭。请打开原文件并重新定位。");
  return doc;
}

function targetError(message) {
  const error = new Error(message);
  error.needsPosition = true;
  return error;
}

async function inDocument(id, work) {
  const doc = findDocument(id);
  const active = app.activeDocument;
  const switchDocument = active.id !== id;
  if (switchDocument) {
    foregroundID = active.id;
    app.activeDocument = doc;
  }
  try {
    return await work(doc);
  } finally {
    foregroundID = null;
    if (switchDocument && Array.from(app.documents).some(d => d.id === active.id)) app.activeDocument = active;
  }
}

// Dimensions alone cannot distinguish a 180° canvas rotation or a canvas flip.
const geometryEvents = ["crop", "trim", "canvasSize", "imageSize", "rotate", "rotateEvent", "flip", "revert", "revealAll"];
action.addNotificationListener(geometryEvents, (event, descriptor) => {
  const target = descriptor?._target || descriptor?.null || [];
  const refs = Array.isArray(target) ? target : [target];
  const docRef = refs.find(r => r?._ref === "document");
  if (["rotate", "rotateEvent", "flip"].includes(event) && !docRef &&
      refs.some(r => r?._ref && r._ref !== "document")) return;
  const id = docRef?._id || descriptor?.documentID || app.activeDocument?.id;
  if (id != null) geometryVersions.set(id, (geometryVersions.get(id) || 0) + 1);
});

function regionTarget() {
  const doc = inputDocument();
  const frame = getFrame(doc);
  if (!frame?.visible) throw new Error("请先选择比例，在当前文档中显示绿色选框。");
  let path = "";
  try { path = doc.path || ""; } catch (_) { /* Unsaved documents have no path. */ }
  return { documentID: doc.id, documentName: doc.title || doc.name || "未命名", path,
    historyID: doc.activeHistoryState.id, documentWidth: doc.width,
    documentHeight: doc.height, geometry: geometryVersions.get(doc.id) || 0, frameID: frame.id,
    bounds: roundedBounds(frame), ratio: frame.name.slice(FRAME_NAME.length) };
}

function checkGeometry(doc, target) {
  if (doc.width !== target.documentWidth || doc.height !== target.documentHeight ||
      (geometryVersions.get(doc.id) || 0) !== target.geometry) {
    throw targetError("画布坐标已变化，请重新定位。");
  }
  // Photoshop can suppress action notifications during another modal operation.
  // Check the intervening history as well, including rotations that preserve size.
  const current = doc.activeHistoryState.id;
  if (current === target.historyID) return;
  let reachedCurrent = false;
  const states = doc.historyStates;
  const canvasEdit = /裁剪|裁切|裁切相片|修边|拼合裁切|画布大小|畫布尺寸|图像大小|影像尺寸|(?:旋转|旋轉|翻转|翻轉).*?(?:画布|畫布|影像)|(?:画布|畫布).*?(?:旋转|旋轉|翻转|翻轉)|^(?:crop|trim|canvas size|image size|rotate canvas|flip canvas|image rotation|revert|reveal all)/i;
  for (let i = states.length - 1; i >= 0; i--) {
    const state = states[i];
    if (state.id === current) reachedCurrent = true;
    if (!reachedCurrent) continue;
    if (state.id === target.historyID) {
      target.historyID = current;
      return;
    }
    if (canvasEdit.test(state.name)) break;
  }
  throw targetError("画布或文档历史已变化，请重新定位。");
}

function validateTarget(target) {
  return modal(() => inDocument(target.documentID, doc => checkGeometry(doc, target)),
    { commandName: "快捷改图 · 核对目标文档" });
}

function recoveryTarget(job) {
  const target = regionTarget();
  if (target.ratio !== job.ratio) throw new Error("请使用 " + job.ratio + " 的绿色选框定位。");
  if (target.documentID !== job.documentID &&
      (Array.from(app.documents).some(doc => doc.id === job.documentID) ||
       target.documentName !== job.documentName || (job.path && target.path !== job.path))) {
    throw new Error("请切换到原工程（" + job.documentName + "）并设置选框。");
  }
  return target;
}

function getFrame(doc) {
  return Array.from(doc.layers).find(layer =>
    layer.name.startsWith(FRAME_NAME) && layer.kind === constants.LayerKind.SOLIDFILL
  );
}

async function editHistory(doc, context, name, work) {
  const suspension = await context.hostControl.suspendHistory({ documentID: doc.id, name });
  try {
    await work();
  } catch (error) {
    await context.hostControl.resumeHistory(suspension, false);
    throw error;
  }
  await context.hostControl.resumeHistory(suspension, true);
}

function frameBounds(doc, ratio, existing) {
  const [x, y] = ratio.split(":").map(Number);
  const selection = doc.selection.bounds;
  const source = existing?.boundsNoEffects || selection;
  const maxWidth = source ? width(source) : doc.width * 0.55;
  const maxHeight = source ? height(source) : doc.height * 0.55;
  const maxScale = Math.floor(Math.min(doc.width / x, doc.height / y));
  if (maxScale < 1) throw new Error("画布太小，无法创建此比例的选框。");
  const scale = Math.min(maxScale, Math.max(1, Math.floor(Math.min(maxWidth / x, maxHeight / y))));
  const w = x * scale;
  const h = y * scale;
  const centerX = source ? (source.left + source.right) / 2 : doc.width / 2;
  const centerY = source ? (source.top + source.bottom) / 2 : doc.height / 2;
  const left = Math.max(0, Math.min(doc.width - w, Math.round(centerX - w / 2)));
  const top = Math.max(0, Math.min(doc.height - h, Math.round(centerY - h / 2)));
  return { left, top, right: left + w, bottom: top + h };
}

async function selectLayer(layer) {
  await play({
    _obj: "select",
    _target: [{ _ref: "layer", _id: layer.id }],
    makeVisible: false
  });
}

async function setFrame(ratio) {
  const id = inputDocument().id;
  await modal(context => inDocument(id, async doc => {
    const previous = getFrame(doc);
    if (previous?.name === FRAME_NAME + ratio) {
      if (previous.visible) await selectLayer(previous);
      else await editHistory(doc, context, "快捷改图 · 显示选框", async () => {
        previous.visible = true;
        await selectLayer(previous);
      });
      return;
    }
    const bounds = frameBounds(doc, ratio, previous);
    await editHistory(doc, context, "快捷改图 · 创建选框", async () => {
      // Select the uppermost layer before creation, then promote the shape
      // to the root if Photoshop inserts it into an expanded group.
      const top = doc.layers[0];
      if (top) await selectLayer(top);
      await play({
        _obj: "make",
        _target: [{ _ref: "contentLayer" }],
        using: {
          _obj: "contentLayer",
          type: { _obj: "solidColorLayer", color: { _obj: "RGBColor", red: 47, grain: 234, blue: 110 } },
          shape: {
            _obj: "rectangle",
            unitValueQuadVersion: 1,
            top: px(bounds.top),
            left: px(bounds.left),
            bottom: px(bounds.bottom),
            right: px(bounds.right)
          }
        },
        _options: { dialogOptions: "dontDisplay" }
      });
      const frame = doc.activeLayers[0];
      if (top && doc.layers[0]?.id !== frame.id) await frame.move(top, constants.ElementPlacement.PLACEBEFORE);
      frame.name = FRAME_NAME + ratio;
      frame.opacity = 32;
      if (previous) await previous.delete();
    });
  }), { commandName: "快捷改图 · 创建选框" });
}

function roundedBounds(layer) {
  const { left, top, right, bottom } = layer.boundsNoEffects;
  return { left: Math.round(left), top: Math.round(top), right: Math.round(right), bottom: Math.round(bottom) };
}

function assertRatio(w, h, ratio, message, tolerance = 0) {
  const [x, y] = ratio.split(":").map(Number);
  // Permit raster rounding in either dimension.
  if (w <= 0 || h <= 0 || Math.abs(w * y - h * x) > Math.max(x + y, h * x * tolerance)) {
    throw new Error(message);
  }
}

function assertResultRatio(image, ratio) {
  assertRatio(image.width, image.height, ratio,
    `模型返回 ${image.width} × ${image.height} px，与 ${ratio} 选框比例不符。`, 0.01);
}

async function capture(target) {
  return modal(context => inDocument(target.documentID, async doc => {
    checkGeometry(doc, target);
    const frame = getFrame(doc);
    if (!frame?.visible) throw new Error("请先点击比例，在当前文档里显示绿色选框。");
    const ratio = frame.name.slice(FRAME_NAME.length);
    const bounds = roundedBounds(frame);
    if (frame.id !== target.frameID || ratio !== target.ratio || Object.keys(bounds).some(key => bounds[key] !== target.bounds[key])) {
      throw new Error("取图前选框已改变，请重新提交当前区域。");
    }
    const w = width(bounds);
    const h = height(bounds);
    if ([bounds.left, bounds.top].some(value => value < 0) ||
        bounds.right > doc.width || bounds.bottom > doc.height) {
      throw new Error("请将绿色选框完整放在画布内。");
    }
    assertRatio(w, h, ratio, "选框比例已改变。请用等比缩放调整选框。");
    if (w * h > MAX_CAPTURE_PIXELS) throw new Error("选框超过 3200 万像素，请缩小选框。");

    const suspension = await context.hostControl.suspendHistory({
      documentID: doc.id, name: "快捷改图 · 读取盖印画面"
    });
    let captured;
    let padded;
    try {
      frame.visible = false;
      captured = await imaging.getPixels({
        documentID: doc.id, sourceBounds: bounds,
        colorSpace: "RGB", colorProfile: sRGB,
        componentSize: 8, applyAlpha: true
      });
      let imageData = captured.imageData;
      if (imageData.width !== w || imageData.height !== h) {
        // getPixels trims fully transparent edges. Restore the exact crop canvas.
        const source = await imageData.getData({ chunky: true });
        const rgb = new Uint8Array(w * h * 3).fill(255);
        const offsetX = captured.sourceBounds.left - bounds.left;
        const offsetY = captured.sourceBounds.top - bounds.top;
        for (let y = 0; y < imageData.height; y++) {
          const row = y * imageData.width * 3;
          rgb.set(source.subarray(row, row + imageData.width * 3), ((y + offsetY) * w + offsetX) * 3);
        }
        padded = await imaging.createImageDataFromBuffer(rgb, {
          width: w, height: h, colorSpace: "RGB", colorProfile: sRGB, components: 3
        });
        imageData = padded;
      }
      const reference = await imaging.encodeImageData({ imageData, base64: true });
      return { ...target, reference };
    } finally {
      try {
        captured?.imageData?.dispose();
        padded?.dispose();
      } finally {
        await context.hostControl.resumeHistory(suspension, false);
      }
    }
  }), { commandName: "快捷改图 · 读取盖印画面" });
}

async function placedBounds(layer) {
  const result = await play({
    _obj: "get",
    _target: [{ _property: "smartObjectMore" }, { _ref: "layer", _id: layer.id }]
  });
  const transform = result.smartObjectMore?.transform;
  if (!Array.isArray(transform) || transform.length !== 8 || !transform.every(Number.isFinite)) {
    throw new Error("Photoshop 无法读取智能对象的位置和尺寸。");
  }
  const [x1, y1, x2, y2, x3, y3, x4, y4] = transform;
  return {
    left: Math.min(x1, x2, x3, x4), top: Math.min(y1, y2, y3, y4),
    right: Math.max(x1, x2, x3, x4), bottom: Math.max(y1, y2, y3, y4)
  };
}

async function placeResult(job, file, modelName) {
  const { bounds } = job;
  const token = storage.localFileSystem.createSessionToken(file);
  await modal(context => inDocument(job.documentID, async doc => {
    checkGeometry(doc, job);
    const frame = getFrame(doc);
    const top = doc.layers[0];
    const selected = Array.from(doc.activeLayers);
    await editHistory(doc, context, "快捷改图 · 贴回 AI 原图", async () => {
      if (frame || top) await selectLayer(frame || top);
      await play({
        _obj: "placeEvent",
        null: { _path: token, _kind: "local" },
        freeTransformCenterState: { _enum: "quadCenterState", _value: "QCSAverage" },
        _options: { dialogOptions: "dontDisplay" }
      });
      const layer = doc.activeLayers[0];
      if (layer?.kind !== constants.LayerKind.SMARTOBJECT) throw new Error("Photoshop 未能置入嵌入式智能对象。");
      const initial = await placedBounds(layer);
      await layer.scale(100 * width(bounds) / width(initial), 100 * height(bounds) / height(initial));
      const scaled = await placedBounds(layer);
      await layer.translate(bounds.left - scaled.left, bounds.top - scaled.top);
      const placed = await placedBounds(layer);
      if (Object.keys(bounds).some(key => Math.abs(placed[key] - bounds[key]) > 0.51)) {
        throw new Error("Photoshop 未能将智能对象精确贴齐选框。");
      }
      layer.name = `快捷改图 · ${modelName}`;
      if (frame) await layer.move(frame, constants.ElementPlacement.PLACEAFTER);
      else if (top && doc.layers[0].id !== layer.id) await layer.move(top, constants.ElementPlacement.PLACEBEFORE);
      await selectLayer(layer);
      await play({
        _obj: "make",
        new: { _class: "channel" },
        at: { _ref: "channel", _enum: "channel", _value: "mask" },
        using: { _enum: "userMaskEnabled", _value: "revealAll" }
      });
      for (let i = 0; i < selected.length; i++) {
        await play({ _obj: "select", _target: [{ _ref: "layer", _id: selected[i].id }],
          ...(i ? { selectionModifier: { _enum: "selectionModifierType", _value: "addToSelection" } } : {}),
          makeVisible: false });
      }
    });
  }), { commandName: "快捷改图 · 贴回 AI 原图" });
}

// Inspect actual canvas pixels, including transparency outside trimmed layer bounds.
async function hasTransparentBackground(doc) {
  let clear = 0, visible = false;
  const minimumClear = Math.max(1, doc.width * doc.height * 0.001);
  for (let top = 0; top < doc.height; top += 256) {
    const bottom = Math.min(top + 256, doc.height);
    const sample = await imaging.getPixels({
      documentID: doc.id, sourceBounds: { left: 0, top, right: doc.width, bottom },
      colorSpace: "RGB", componentSize: 8, applyAlpha: false
    });
    const data = sample.imageData;
    try {
      clear += doc.width * (bottom - top) - data.width * data.height;
      if (data.components === 3 && data.width && data.height) visible = true;
      if (data.components === 4) {
        const pixels = await data.getData({chunky: true});
        for (let i = 3; i < pixels.length; i += 4) {
          if (pixels[i] === 0) clear++;
          else visible = true;
        }
      }
      if (visible && clear >= minimumClear) return true;
    } finally { data.dispose(); }
  }
  return false;
}

async function prepareTransparentResult(image) {
  const fs = storage.localFileSystem;
  const folder = await fs.getTemporaryFolder();
  const name = "quick-edit-alpha-" + Date.now() + "-" + Math.random().toString(36).slice(2);
  const source = await folder.createFile(name + "." + image.extension, { overwrite: false });
  let output;
  try {
    await source.write(image.bytes.buffer.slice(image.bytes.byteOffset, image.bytes.byteOffset + image.bytes.byteLength), { format: storage.formats.binary });
    return await modal(async () => {
      const original = app.activeDocument;
      let doc;
      try {
        foregroundID = original?.id;
        doc = await app.open(source);
        if (await hasTransparentBackground(doc)) return image;
        try {
          await play({ _obj: "autoCutout", sampleAllLayers: true, _options: {dialogOptions:"dontDisplay"} });
          if (!doc.selection.bounds) throw new Error("选区为空");
          // Duplicating also creates an editable pixel layer when the input is a locked JPEG background.
          const originalLayer = doc.activeLayers[0];
          const subject = await originalLayer.duplicate();
          await selectLayer(subject);
          originalLayer.visible = false;
          await play({ _obj: "make", new: {_class:"channel"},
            at: {_ref:"channel", _enum:"channel", _value:"mask"},
            using: {_enum:"userMaskEnabled", _value:"revealSelection"} });
          if (!await hasTransparentBackground(doc)) throw new Error("未识别到可分离的主体和背景");
        } catch (e) {
          throw new Error("返回图缺少透明背景，Photoshop 未能分离主体：" + e.message + "。可重试处理已有结果。");
        }
        output = await folder.createFile(name + "-subject.png", { overwrite: false });
        await doc.saveAs.png(output, {}, true);
        const bytes = new Uint8Array(await output.read({ format: storage.formats.binary }));
        return { bytes, extension: "png", width: doc.width, height: doc.height };
      } finally {
        try { if (doc) await doc.closeWithoutSaving(); }
        finally {
          foregroundID = null;
          if (original && Array.from(app.documents).some(d => d.id === original.id)) app.activeDocument = original;
        }
      }
    }, {commandName:"快捷改图 · 检查透明背景并提取主体"});
  } finally {
    for (const file of [source, output]) if (file) {
      try { await file.delete(); } catch (_) { /* UXP also cleans its temporary folder. */ }
    }
  }
}

async function convertImageToJpeg(file) {
  let converted;
  await modal(async () => {
    const originalDocument = app.activeDocument;
    let document;
    try {
      foregroundID = originalDocument?.id;
      document = await app.open(file);
      try {
        const maxSide = Math.max(document.width, document.height);
        const scale = Math.min(1, 2048 / maxSide);
        const pixels = await imaging.getPixels({
          documentID: document.id,
          sourceBounds: { left: 0, top: 0, right: document.width, bottom: document.height },
          targetSize: {
            width: Math.max(1, Math.round(document.width * scale)),
            height: Math.max(1, Math.round(document.height * scale))
          },
          colorSpace: "RGB",
          colorProfile: "sRGB IEC61966-2.1",
          componentSize: 8,
          applyAlpha: true
        });
        try {
          const data = await imaging.encodeImageData({ imageData: pixels.imageData, base64: true });
          const binary = atob(data);
          const bytes = new Uint8Array(binary.length);
          for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
          converted = { mimeType: "image/jpeg", bytes };
        } finally {
          pixels.imageData.dispose();
        }
      } finally {
        await document.closeWithoutSaving();
      }
    } finally {
      foregroundID = null;
      if (originalDocument && Array.from(app.documents).some(item => item.id === originalDocument.id)) {
        app.activeDocument = originalDocument;
      }
    }
  }, { commandName: "快捷改图 · 转换参考图片" });
  return converted;
}

module.exports = { regionTarget, validateTarget, recoveryTarget, setFrame, capture, placeResult, assertResultRatio, convertImageToJpeg, prepareTransparentResult };
