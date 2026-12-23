// 防窥卫士 — 推理引擎纯数学部分（不依赖 ort，可在普通 Node 里单测/差分验证）
//
// 为什么单独成文件：
//   1) onnxruntime-web 的 wasm 运行时要靠 Node 上下文（Electron 渲染进程里初始化即崩，
//      2026-12-10 实测：渲染进程/Worker 里任何 session 创建都触发 wasm CHECK 崩溃，
//      而主进程 worker_threads 里稳定 33~38ms/帧）；
//   2) 解码逻辑必须能脱离运行时做差分验证（与 cv2.FaceDetectorYN 逐位对齐）。

'use strict';

const YUNET_STRIDES = [8, 16, 32]; // YuNet 2023mar 的分 stride 网格

// RGBA（canvas ImageData）→ CHW float32 BGR 0~255（模型输入约定：BGR、不归一、不换序）
function rgbaToChwBgr(rgba, size, out) {
  const px = size * size;
  const t = out && out.length === 3 * px ? out : new Float32Array(3 * px);
  // v1.5.2 修：canvas ImageData 是 RGBA（通道0=R），模型要 BGR —— 原来直接把 R 塞进 B 槽，
  // 等于喂 RGB。cv2 差分验证过 BGR 才逐位对齐（RGB 序 box/kps 偏 6~7px）。
  for (let p = 0, o = 0; p < px; p++, o += 4) {
    t[p] = rgba[o + 2];          // B ← RGBA 的第 3 个通道
    t[px + p] = rgba[o + 1];     // G
    t[2 * px + p] = rgba[o];     // R ← 第 1 个通道
  }
  return t;
}

// 活体输入：RGBA → CHW float32 BGR /255（屏风 python 流程的 JS 等价）
function rgbaToChwRgbNorm(rgba, size, out) {
  const px = size * size;
  const t = out && out.length === 3 * px ? out : new Float32Array(3 * px);
  // 通道序实测为 **RGB**（v1.5.2 端到端验证）：把活体也改成 BGR 后，lena 真脸从 real
  // 直接翻成 spoof —— 说明这个量化 MiniFASNet 是按 RGB 训练的，与 YuNet(BGR) 相反。
  // 两个模型各自用对的序，别再"统一"。
  for (let p = 0, o = 0; p < px; p++, o += 4) {
    t[p] = rgba[o] / 255;            // R
    t[px + p] = rgba[o + 1] / 255;   // G
    t[2 * px + p] = rgba[o + 2] / 255; // B
  }
  return t;
}

function iouOf(a, b) {
  const ix = Math.max(0, Math.min(a.x1 + a.w, b.x1 + b.w) - Math.max(a.x1, b.x1));
  const iy = Math.max(0, Math.min(a.y1 + a.h, b.y1 + b.h) - Math.max(a.y1, b.y1));
  const inter = ix * iy;
  return inter / (a.w * a.h + b.w * b.h - inter + 1e-9);
}

// YuNet 后处理：cls/obj/bbox/kps（三组 stride）→ 人脸框 + 5 关键点 + 分数
// 与 cv2.FaceDetectorYN 逐位等价（2026-12-10 用 cv2 5.0.0 差分：box/kps 误差 0.00px、score 相同）：
//   score = sqrt(min(cls,1) * min(obj,1))
//   cx = (col + bbox[0]) * stride，w = exp(bbox[2]) * stride（kps 同格内偏移语义）
function decodeYuNet(out, opts) {
  const o = opts || {};
  const detW = o.detW || 640;
  // 0.20 是解码安全下限；实际检测阈值由 detector.getScoreThreshold() 决定（极灵敏档 0.22 仍高于此）
  const scoreThresh = o.scoreThresh === undefined ? 0.20 : o.scoreThresh;
  const nmsIou = o.nmsIou === undefined ? 0.30 : o.nmsIou;
  const topK = o.topK === undefined ? 5000 : o.topK;
  const faces = [];
  for (const s of YUNET_STRIDES) {
    const cls = out['cls_' + s].data, obj = out['obj_' + s].data;
    const bbox = out['bbox_' + s].data, kps = out['kps_' + s].data;
    const gw = detW / s, n = cls.length;
    for (let i = 0; i < n; i++) {
      const score = Math.sqrt(Math.min(cls[i], 1) * Math.min(obj[i], 1));
      if (score < scoreThresh) continue;
      const row = (i / gw) | 0, col = i - row * gw;
      const cx = (col + bbox[i * 4]) * s, cy = (row + bbox[i * 4 + 1]) * s;
      const w = Math.exp(bbox[i * 4 + 2]) * s, h = Math.exp(bbox[i * 4 + 3]) * s;
      const pts = [];
      for (let k = 0; k < 5; k++) {
        pts.push({ x: (col + kps[i * 10 + 2 * k]) * s, y: (row + kps[i * 10 + 2 * k + 1]) * s });
      }
      faces.push({ x1: cx - w / 2, y1: cy - h / 2, w, h, score, kps: pts });
    }
  }
  faces.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const c of faces) {
    let ok = true;
    for (const k of keep) { if (iouOf(c, k) > nmsIou) { ok = false; break; } }
    if (ok) keep.push(c);
    if (keep.length >= topK) break;
  }
  return keep;
}

// 活体分类：MiniFASNet 两分类 logits → {status, margin}
// 类别序与屏风 python 引擎严格一致（insightface_engine/service.py: real_logit=raw[0], spoof_logit=raw[1]）：
//   margin = real - spoof，≥ 阈值判 real，否则 spoof（没有中间档——与屏风同语义）
function classifyLiveness(scores, realMargin) {
  const real = scores[0], spoof = scores[1];
  const margin = real - spoof;
  return { status: margin >= realMargin ? 'real' : 'spoof', margin };
}

module.exports = { YUNET_STRIDES, rgbaToChwBgr, rgbaToChwRgbNorm, decodeYuNet, classifyLiveness, iouOf };
