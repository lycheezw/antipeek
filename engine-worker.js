// 防窥卫士 — 推理引擎 worker（worker_threads，跑在主进程侧）
//
// 为什么不在渲染进程里跑 ort：2026-12-10 实测 onnxruntime-web 的 wasm 运行时
//   在 Electron 渲染进程（含 Web Worker、jsep/asyncify 变体）里一创建 session 就
//   wasm CHECK 崩溃（exitCode 0x80000003）。主进程 worker_threads 里稳定：
//   YuNet 640×640 33~38ms（4 线程）/ 活体 128×128 10~13ms。
// 通信：postMessage + transferList（所有权转移零拷贝，非克隆），帧数据只在本机内存里过一遍，不落盘。

'use strict';

const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = workerData.root;
const core = require(path.join(ROOT, 'engine-core.js'));

const DET_W = 640;           // YuNet 2023mar 静态输入
const ANTI_SIZE = 128;       // MiniFASNet 输入
const REAL_MARGIN = 0.5;

let ort = null;
let yunet = null, yunetInput = '';
let anti = null, antiInput = '';
let ready = false;
const queue = []; // 初始化完成前的请求先排队（主进程会等 ready 再发，这里是兜底）

async function init() {
  ort = require(path.join(ROOT, 'node_modules', 'onnxruntime-web'));
  const distDir = path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist');
  const wasm = fs.readFileSync(path.join(distDir, 'ort-wasm-simd-threaded.wasm'));
  ort.env.wasm.wasmBinary = wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength);
  // Node 上下文里 SharedArrayBuffer 可用，多线程能真正生效（渲染进程没有 COI，只能单线程）
  ort.env.wasm.numThreads = Math.max(1, Math.min(4, (os.cpus() || []).length - 1));
  ort.env.logLevel = 'error';

  const yunetBytes = fs.readFileSync(path.join(ROOT, 'models', 'face_detection_yunet_2023mar.onnx'));
  yunet = await ort.InferenceSession.create(
    yunetBytes.buffer.slice(yunetBytes.byteOffset, yunetBytes.byteOffset + yunetBytes.byteLength),
    { executionProviders: ['wasm'], graphOptimizationLevel: 'all' },
  );
  yunetInput = yunet.inputNames[0];

  const antiBytes = fs.readFileSync(path.join(ROOT, 'models', 'best_model_quantized.onnx'));
  anti = await ort.InferenceSession.create(
    antiBytes.buffer.slice(antiBytes.byteOffset, antiBytes.byteOffset + antiBytes.byteLength),
    { executionProviders: ['wasm'], graphOptimizationLevel: 'all' },
  );
  antiInput = anti.inputNames[0];

  // 预热：WASM 首帧编译/内存页增长放在启动时，不落在第一次真实检测上
  await yunet.run({ [yunetInput]: new ort.Tensor('float32', new Float32Array(3 * DET_W * DET_W), [1, 3, DET_W, DET_W]) });
  await anti.run({ [antiInput]: new ort.Tensor('float32', new Float32Array(3 * ANTI_SIZE * ANTI_SIZE), [1, 3, ANTI_SIZE, ANTI_SIZE]) });

  parentPort.postMessage({ type: 'ready', threads: ort.env.wasm.numThreads });
}

const yunetBuf = new Float32Array(3 * DET_W * DET_W);

async function runYunet(rgba) {
  core.rgbaToChwBgr(new Uint8ClampedArray(rgba), DET_W, yunetBuf);
  const out = await yunet.run({ [yunetInput]: new ort.Tensor('float32', yunetBuf, [1, 3, DET_W, DET_W]) });
  return core.decodeYuNet(out, { detW: DET_W });
}

async function runLiveness(rgba) {
  const chw = core.rgbaToChwRgbNorm(new Uint8ClampedArray(rgba), ANTI_SIZE);
  const out = await anti.run({ [antiInput]: new ort.Tensor('float32', chw, [1, 3, ANTI_SIZE, ANTI_SIZE]) });
  const names = anti.outputNames;
  const data = out[names[0]].data;
  return core.classifyLiveness(data, REAL_MARGIN);
}

function handle(msg) {
  if (!msg || !msg.id) return;
  const job = msg.type === 'yunet' ? runYunet(msg.rgba) : runLiveness(msg.rgba);
  job.then((r) => parentPort.postMessage({ id: msg.id, ok: true, result: r }),
    (e) => parentPort.postMessage({ id: msg.id, ok: false, error: String((e && e.message) || e) }));
}

parentPort.on('message', (msg) => {
  if (!ready) { queue.push(msg); return; }
  handle(msg);
});

init().then(
  () => {
    ready = true;
    for (const msg of queue.splice(0)) handle(msg);
  },
  (e) => parentPort.postMessage({ type: 'error', error: String((e && e.message) || e) }),
);
