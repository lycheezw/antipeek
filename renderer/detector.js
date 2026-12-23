// 防窥卫士 — 检测循环（渲染进程，纯本地）
//
// 判定（朝向门 + 活体门 + 双闸，一句话版；以 package.json 版本为准）：
//   最大脸 = 你自己，永不遮；
//   其余任何脸（坐/站、线上/线下，≥10% 帧高）只要脸朝向你的屏幕且是活体
//     → 3 帧确认 + 主进程 2 帧计分 → 约 1~2.5 秒遮屏；
//   唯一脸（你不在画面）＝朝屏 + 活体 + 站定高度带（座位线上方 ≥0.5×seatH）+ 明显小于你的坐姿脸
//     + 同位置持续 5 秒 → 也遮（同事挡住你时不漏）；
//   横穿画面的人（每帧位移 > 0.5×脸高 = 行走速度，锁 1 秒；停下 1 秒后解锁）即使朝屏也不遮（路过位移闸）；
//   看窗外 / 看自己屏幕 / 侧脸 / 低头 / 照片翻拍（活体 spoof）→ 不遮（2026-12-09/10 用户拍板）；
//
// 视觉后端（v1.4.0）：YuNet ONNX 找脸（640 输入，实测 33~38ms/帧，取代 tfjs ssd_mobilenetv1 ~300ms）
//   + MiniFASNet INT8 活体（照片/海报/视频翻拍判 spoof，屏风同款模型，10~13ms/张）。
//   推理不在渲染进程跑：onnxruntime-web 的 wasm 在 Electron 渲染进程（含 Web Worker、
//   jsep/asyncify 变体）里一建 session 就 CHECK 崩溃（2026-12-10 实测 exitCode 0x80000003），
//   统一放主进程 worker_threads（main.js 的 engine worker）；渲染进程只负责抓帧/裁剪，
//   经 IPC 把 RGBA 交给引擎（transfer 零拷贝），拿回检测结果——帧数据不出本机、不落盘。
//   YuNet 后处理（engine-core.js）用 JS 复刻 cv2.FaceDetectorYN：2026-12-10 与 cv2 5.0.0
//   差分验证 box/kps 误差 0.00px、score 完全一致；通道序 BGR、不归一。
//   tfjs/face-api/opencv.js 依赖全部移除。
// 注意：整文件包在 IIFE 里——同页 ui.js 已声明 ipcRenderer，顶层 const 会冲突。
(() => {
  'use strict'; // 未声明赋值立即抛错——防变量漏声明再靠隐式全局侥幸（v1.4.5 soloTrack 事故）
  const { ipcRenderer } = require('electron');
  ipcRenderer.send('detect-log', 'detector.js loaded');

  (async () => {
    try {
      const ANTI_SPOOF_INPUT_SIZE = 128;  // 活体模型输入边长（屏风同款）
      const ANTI_SPOOF_EXPANSION = 1.5;   // 活体裁剪扩张系数（屏风同款）
      const MIN_LIVENESS_FACE_SIZE = 48;  // 活体裁剪最小脸宽（视频空间 px，另叠加 5% 帧高地板 —— 见 livenessOf）
      const DET_W = 640;                  // YuNet 2023mar 静态 640×640 输入

      let opts = null;      // { scoreThresh }：YuNet 置信度阈值（灵敏度档位映射）
      let captureCtx = null;  // 离屏 canvas 2D context（活体裁剪共用）
      let frameCanvas = null, frameCtx = null; // 检测帧下采样 canvas

      // 单帧检测：画布 640×640 ImageData → 主进程推理引擎（YuNet）→ 人脸框 + 5 关键点
      // 推理不在渲染进程：onnxruntime-web 的 wasm 在渲染进程/Worker 里一建 session 就崩
      // （2026-12-10 实测 0x80000003），统一放主进程 worker_threads（YuNet 33~38ms/帧）。
      async function detectFaces(frameData) {
        return ipcRenderer.invoke('engine:yunet', frameData.data);
      }

      async function ensureModel() {
        if (opts) return;
        await ipcRenderer.invoke('engine:ready');   // 等主进程 worker 把两个模型载好（启动时已预载）
        await detectFaces({ data: new Uint8ClampedArray(DET_W * DET_W * 4) }); // 预热一次 IPC + 推理链路
        opts = { ready: true }; // 仅作"模型已就绪"标志；真实分数阈值走 getScoreThreshold()
        ipcRenderer.send('detect-log', 'face models ready (main-process worker: yunet + minifasnet)');
      }

      // 活体裁剪：以脸框为中心的方形 crop（边长 = max(w,h)×1.5），直绘 128×128 RGBA，
      // 归一化/通道序交给主进程引擎（屏风 python 流程的等价物，CHW BGR /255）
      function antiSpoofCrop(video, box) {
        const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
        const cropSize = Math.max(1, Math.round(Math.max(box.width, box.height) * ANTI_SPOOF_EXPANSION));
        const sx = Math.round(cx - cropSize / 2), sy = Math.round(cy - cropSize / 2);
        if (!captureCtx) {
          const c = document.createElement('canvas');
          c.width = ANTI_SPOOF_INPUT_SIZE; c.height = ANTI_SPOOF_INPUT_SIZE;
          captureCtx = c.getContext('2d', { willReadFrequently: true });
        }
        captureCtx.fillStyle = '#000';
        captureCtx.fillRect(0, 0, ANTI_SPOOF_INPUT_SIZE, ANTI_SPOOF_INPUT_SIZE); // 出界区域补黑（屏风用 reflect101，边缘脸占比极小）
        captureCtx.drawImage(video, sx, sy, cropSize, cropSize, 0, 0, ANTI_SPOOF_INPUT_SIZE, ANTI_SPOOF_INPUT_SIZE);
        return captureCtx.getImageData(0, 0, ANTI_SPOOF_INPUT_SIZE, ANTI_SPOOF_INPUT_SIZE).data;
      }

      // 活体推断：real（margin ≥ 0.5）/ spoof（照片翻拍）/ insufficient（脸太小或裁剪失败）
      async function livenessOf(video, box, score) {
        const result = { status: 'insufficient', margin: null };
        try {
          // 活体分数下限 0.22（v1.8.6 从 0.30 再下调，对齐最低检出档）：07:28 实锤桌面静物鬼框
          // 分数 0.22~0.29 恰好压在 0.30 地板下 → 永远 insufficient → 被"宁可错杀放行"规矩放进
          // 候选连环触发。真访客与景物的本质区别=真脸迟早出 real 票，静物永远 spoof——让活体
          // 覆盖到 0.22 才能走投票否决。物理下限 MIN_LIVENESS_FACE_SIZE 仍是硬线（脸太小裁剪无意义）。
          // 视频空间：绝对下限 48px 在 1080p 下只占 2.2% 帧高（太小，裁 128 没意义），
          // 因此叠加 5% 帧高地板（v1.5.2 单位口径修正）
          const minLive = Math.max(MIN_LIVENESS_FACE_SIZE, (video.videoHeight || 480) * 0.05);
          if (Math.min(box.width, box.height) < minLive || score < 0.22) return result;
          const crop = antiSpoofCrop(video, box);
          const r = await ipcRenderer.invoke('engine:liveness', crop);
          result.margin = r.margin;
          result.status = r.status; // 'real' | 'spoof'（类别序与屏风 python 一致）
        } catch (err) {
          result.status = 'unavailable';
        }
        return result;
      }

  // 朝向：YuNet 5 点（[0]右眼/[1]左眼/[2]鼻尖/[3]右嘴角/[4]左嘴角），0 = 正脸
  //（自带归一化，绕开 face-api yaw 像素差坑）
  function facingOf5(points) {
    const d1 = Math.hypot(points[2].x - points[0].x, points[2].y - points[0].y);
    const d2 = Math.hypot(points[2].x - points[1].x, points[2].y - points[1].y);
    return Math.abs((d1 - d2) / (d1 + d2 + 1e-6));
  }
  // 低头代理：眼-嘴竖直跨度 / 瞳距（水平）。纯俯仰旋转只压缩竖直量、水平瞳距不变，
  // 比值随低头单调缩小。正脸实测 ≈0.6~1.0，低头 45°+ 压到 <0.45。口罩时嘴角为估点，偏保守方向（不遮）。
  function pitchOf5(points) {
    const eyeMidY = (points[0].y + points[1].y) / 2;
    const mouthMidY = (points[3].y + points[4].y) / 2;
    const interOcular = Math.abs(points[1].x - points[0].x);
    return (mouthMidY - eyeMidY) / (interOcular + 1e-6);
  }
  const PITCH_MIN = 0.45; // 低于此 = 明显低头（看手机/看键盘），不算朝向屏幕
  const PITCH_MAX = 2.2;  // 高于此 = 极抬头/几何畸变（5 点估角失效），同样不算朝向屏幕


      let starting = false;
      let startGen = 0;       // 每次启动/停止递增；在途的旧 start 发现代号变了就自行收尾，不复活旧流
      let wantOn = false;     // 期望摄像头运行
      let retryTimer = null;
      let reconnectTimer = null; // 解锁/唤醒后的延迟重连（避开 Hello 释摄像头的窗口）
      let retryDelayMs = 2000;
      let failSince = 0;      // 连续失败起点（主进程看门狗据此判断断流）
      let stallSince = 0;     // 画面冻结起点（轨道还在但一直没有新帧）
      let lastReconnectAt = 0;
      let lastLoopErrLog = 0;
      let lastHealthLog = 0;
      let lastFacesLog = 0; // [faces] 误遮取证限频
      let lastPhotoN = 0;   // 最近一帧被照片否决的轨迹数（health pv= 取证）
      let lastBiggest = null; // 上一帧最大脸（自我运动闸：你在动时第二框多半是检测残影）
      let prevGray = null;    // 上一帧抽样灰度（工位动静门：帧间差分判"画面有没有动静"）
      let changedMask = null; // v1.9.4：帧差掩码（1=该像素 |Δ|>14）——脸框内动静=真人在动的活人证据
      let motionRun = 0;      // v1.0.5：连续真动静帧数（≥2 才算有人，单帧曝光跳变/噪点不算）
      let faceRun = 0;        // v1.0.5：连续检到人脸帧数（≥2 才算有人，单帧鬼框不算）
      const BOX_MOTION_MIN = 0.02; // 框内明显变化像素占比 ≥2% 算"这张脸在动"（静物/照片鬼框≈0~0.5%）
      let lastPresenceAt = 0;  // 最后一次确认"座位有人"的时刻（presence 丢帧容忍用）
      const PRESENCE_GRACE_MS = 5000; // 单帧漏检容忍：转头/低头/光线抖动不能让离座计时跟着跳
      let camStartAt = 0;     // 本次摄像头启动的时刻（座位线学习窗口用）
      let running = false;
      let stream = null;
      let timer = null;
      let lastVideoTime = -1;
      function sendDetect(p) {
        if (p && p.ok) failSince = 0;
        else if (!failSince) failSince = Date.now();
        ipcRenderer.send('detect', p);
      }
      function stopTracks(s) { try { for (const t of s.getTracks()) t.stop(); } catch {} }
      function releaseVideo() {
        const { video } = window.__camState();
        if (video) video.srcObject = null;
        window.dispatchEvent(new CustomEvent('antipeek-cam', { detail: false }));
      }
      // 摄像头起不来（被系统占用/锁屏切断/驱动未就绪）时按 2s→4s→…→60s 退避持续重试，直到不需要运行为止
      function scheduleRetry() {
        if (retryTimer || !wantOn || running) return;
        const delay = retryDelayMs;
        retryDelayMs = Math.min(retryDelayMs * 2, 60000);
        ipcRenderer.send('detect-log', 'retry camera in ' + delay + 'ms');
        retryTimer = setTimeout(() => { retryTimer = null; if (wantOn) start(); }, delay);
      }

      async function start() {
        if (running || starting) return; // 重入防护：快速双击不会产生双定时器双流
        wantOn = true;
        const gen = ++startGen;
        starting = true;
        try {
          await ensureModel();
          const { video } = window.__camState();
          // 分辨率拉到硬件绝对上限：ideal 给 4K 级超大值，摄像头按自身能力给最大画面。
          // 拿到流后读 getCapabilities/getSettings 把"硬件上限 vs 实际拿到"写进日志取证
          const s = await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 4096 }, height: { ideal: 2160 }, frameRate: { ideal: 30 } },
            audio: false,
          });
          for (const t of s.getVideoTracks()) {
            let cap = '?', got = '?';
            try { const c = t.getCapabilities(); cap = c && c.width ? c.width.max + 'x' + c.height.max : '?'; } catch {}
            try { const g = t.getSettings(); got = g && g.width ? g.width + 'x' + g.height : '?'; } catch {}
            ipcRenderer.send('detect-log', `camera cap: hardware_max=${cap} got=${got}`);
          }
          if (gen !== startGen) { stopTracks(s); return; } // 期间被 stop()/强制重连：不复活旧流
          stream = s;
          video.srcObject = s;
          await video.play();
          if (gen !== startGen) { // play 期间被 stop()/强制重连
            stopTracks(s);
            if (stream === s) stream = null;
            return;
          }
          // 摄像头被拔出/系统回收轨道：立即上报并重建流（我们自己 stop() 引起的 ended 不处理）
          for (const t of s.getVideoTracks()) {
            t.onended = () => {
              if (!wantOn) return;
              ipcRenderer.send('detect-log', 'track ended');
              sendDetect({ ok: false });
              forceReconnect('track ended');
            };
          }
          ipcRenderer.send('detect-log', 'camera ok');
          window.dispatchEvent(new CustomEvent('antipeek-cam', { detail: true }));
          running = true;
          camStartAt = Date.now(); // 学习期起点（配合 learnFrames 帧数窗口）
          learnFrames = 0; // 每次拉起摄像头重学 20 帧：EMA 微调座位线，坐姿变了能跟上
          // 注意不清 seatY/seatH：座位没有因为重连而物理移动，清了反而可能学到别人
          failSince = 0;
          stallSince = 0;
          retryDelayMs = 2000;
          lastVideoTime = -1;
          timer = setInterval(loop, 100);
        } catch (err) {
          if (stream) { stopTracks(stream); stream = null; }
          ipcRenderer.send('detect-log', 'start fail: ' + (err && err.message));
          sendDetect({ ok: false });
          if (gen === startGen && wantOn) scheduleRetry(); // 失败不是终点：退避后继续试
        } finally {
          if (gen === startGen) starting = false;
        }
      }

      function stop() {
        wantOn = false;
        startGen++;
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        running = false;
        starting = false;
        failSince = 0;
        stallSince = 0;
        tracks = []; // 轨迹随时间衰减，停/重连后必须清，否则隔天还拿旧位置比
        soloTrack = null; // v1.5.2：单脸驻留计时也要清 —— 否则停保护几分钟后重开，旧 born 让"5 秒驻留"秒满足 → 0.3 秒内误遮
        if (timer) { clearInterval(timer); timer = null; }
        if (stream) { stopTracks(stream); stream = null; }
        releaseVideo();
        ipcRenderer.send('detect-log', 'camera stopped');
      }

      // 流已经不可用（冻结/断流）或系统刚解锁、唤醒：立即重建摄像头流
      function forceReconnect(reason) {
        if (!wantOn) return;
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        if (timer) { clearInterval(timer); timer = null; }
        running = false;
        starting = false;
        startGen++; // 作废在途的旧 start
        if (stream) { stopTracks(stream); stream = null; }
        releaseVideo();
        ipcRenderer.send('detect-log', 'reconnect: ' + reason);
        start();
      }

      // 主进程 control 事件：开启保护 → 启动摄像头；关闭 → 停止并清理
      ipcRenderer.on('control', (_e, c) => {
        if (c.on) { stallSince = 0; failSince = 0; }
        if (c.on) start(); else stop(); // stop 幂等：保护关闭时连同在途启动、重试定时器一并取消
      });
      // 主进程在解锁/唤醒时通知：流若已不可用就重建，不等 5 秒冻结判定。
      // 延迟 1.5 秒：解锁瞬间 Windows Hello 还在释放摄像头，
      // 立刻抢会撞上 "Device in use"（2026-11-26 日志实锤）
      ipcRenderer.on('detector:reconnect', () => {
        if (!wantOn) return;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (wantOn && (failSince || stallSince)) forceReconnect('解锁/唤醒');
        }, 1500);
      });

      let busy = false;

      async function loop() {
        if (!running || busy) return; // 帧未算完不叠加（识别耗时可能超过 100ms 节拍）
        busy = true;
        try {
          const { video } = window.__camState();
          if (!video || video.readyState < 2) return;
          if (video.currentTime === lastVideoTime) {
            // 本拍没有新帧：偶发属正常（识别比摄像头出帧快），不算失败；
            // 持续 5 秒没有新帧 = 流冻结（驱动挂起/被系统切断）→ 重建流
            if (!stallSince) stallSince = Date.now();
            else if (Date.now() - stallSince >= 5000 && Date.now() - lastReconnectAt >= 5000) {
              lastReconnectAt = Date.now();
              forceReconnect('画面冻结 ' + Math.round((Date.now() - stallSince) / 1000) + 's');
            }
            return;
          }
          stallSince = 0;
          lastVideoTime = video.currentTime;

          // 人脸检测（YuNet ONNX @640 拉伸输入，ort wasm ~15-55ms）+ 5 点朝向 + 活体
          if (!frameCanvas) {
            frameCanvas = document.createElement('canvas');
            frameCanvas.width = DET_W; frameCanvas.height = DET_W;
            frameCtx = frameCanvas.getContext('2d', { willReadFrequently: true });
          }
          frameCtx.drawImage(video, 0, 0, DET_W, DET_W);
          const frameData = frameCtx.getImageData(0, 0, DET_W, DET_W);
          // 工位动静门（v1.9.3，用户令"只要我在工位上就不能锁屏"）：帧间亮度差分。你坐在工位上
          // 低头看文件/手机时脸可能完全不入画，但身体/手的动静骗不了差分——画面有变化 = 有人。
          // v1.0.5：① 先估全帧平均亮度漂移再扣除（摄像头自动曝光/屏幕光变化是整帧一起变，
          // 真人手/身体是局部变化）——2026-12-23 实锤：离开后 mv 频繁误报把离座计时反复清零；
          // ② 连续 2 帧才算真动静（单帧曝光跳变/噪点不算）。
          // 阈值 14/0.4%：摄像头噪点远低于此，真人挪动远高于此。误判方向安全：宁可把"有动静"判多。
          let motion = false;
          {
            const d = frameData.data;
            const n = d.length >> 2;
            if (!changedMask || changedMask.length !== n) changedMask = new Uint8Array(n);
            if (prevGray && prevGray.length === n) {
              // 全局亮度漂移（抽样 1/16 估均值，~0.1ms）
              let shiftSum = 0, shiftN = 0;
              for (let i = 0; i < n; i += 16) {
                const j = i << 2;
                shiftSum += (d[j] * 0.299 + d[j + 1] * 0.587 + d[j + 2] * 0.114) - prevGray[i];
                shiftN++;
              }
              const shift = shiftN ? shiftSum / shiftN : 0;
              let changed = 0, sampled = 0;
              for (let i = 0; i < n; i++) {
                const j = i << 2;
                const g = (d[j] * 0.299 + d[j + 1] * 0.587 + d[j + 2] * 0.114) | 0;
                const dg = g - prevGray[i] - shift;
                const c = dg > 14 || dg < -14;
                changedMask[i] = c ? 1 : 0;
                if (c) changed++;
                prevGray[i] = g;
                sampled++;
              }
              if (changed / sampled > 0.004) motion = true;
            } else {
              prevGray = new Uint8Array(n);
              for (let i = 0; i < n; i++) {
                const j = i << 2;
                prevGray[i] = (d[j] * 0.299 + d[j + 1] * 0.587 + d[j + 2] * 0.114) | 0;
              }
              changedMask.fill(0);
            }
          }
          motionRun = motion ? motionRun + 1 : 0;
          // v1.9.4：脸框内像素动静占比（640 检测网格）。真人头动/嘴动 → 框内一片像素在变；
          // 静物/照片鬼框 → 只有噪点级零星变化。专治"真人侧脸被活体模型误判 spoof 后永不计数"。
          const boxMotionOf = (bx) => {
            const kx = DET_W / (video.videoWidth || 640), ky = DET_W / (video.videoHeight || 480);
            const x0 = Math.max(0, Math.floor(bx.x * kx)), x1 = Math.min(DET_W - 1, Math.ceil((bx.x + bx.width) * kx));
            const y0 = Math.max(0, Math.floor(bx.y * ky)), y1 = Math.min(DET_W - 1, Math.ceil((bx.y + bx.height) * ky));
            let tot = 0, hit = 0;
            for (let yy = y0; yy <= y1; yy++) {
              const row = yy * DET_W;
              for (let xx = x0; xx <= x1; xx++) { hit += changedMask[row + xx]; tot++; }
            }
            return tot ? hit / tot : 0;
          };
          const dets = await detectFaces(frameData);
          const scaleX = video.videoWidth / DET_W;
          const scaleY = video.videoHeight / DET_W;

          const frameH = video.videoHeight || 480;
          // 小杂框过滤：与候选阶段的 hMin(10%) 统一（v1.5.2 —— 原来这里 8%，8~10% 的框会
          // 白跑一次活体推理(~10ms/张)再被 10% 拦掉，纯浪费）
          const minH = frameH * 0.1;
          // 同脸去重（2026-12-10 误遮实锤：YuNet 多尺度输出把同一张脸检出成两个大小不同的框，
          // IoU 可以低到 0.3 以下躲过 NMS → 最大脸算你、那个小框算"陌生人"，单帧就够触发。
          // 判据不看 IoU 看"同一个人"：中心距 < 0.55×较大框高 且 框高比 > 0.30 → 同一张脸，保大）。
          // 2026-12-17：距离 0.45→0.55——08:50 实锤同脸二框中心距 157px、hMax=298 擦肩漏去重。
          // 2026-12-23：框高比下限 0.45→0.30——10:41:26/10:42:51 两次误判实锤：你的脸 h=255~332，
          // 同脸小框 h=108~122（0.37~0.45×）+ 中心距 ~115px（0.45×hMax）+ 分数 0.55~0.60 活体 real，
          // 刚好卡在 0.45 下限之下漏去重 → 小框当成陌生人触发。
          // 真实两人贴近场景中心距 ≥0.55×hMax（300px+）不受影响；中心距 <0.55×hMax 且小框 <0.45×
          // 大框 = 两框实质重叠在同一个人脸上，不可能是第二个人。
          const dedup = [];
          const sameOnePerson = (a, b) => {
            const d = Math.hypot(a.x - b.x, a.y - b.y);
            const hMax = Math.max(a.h, b.h), hMin2 = Math.min(a.h, b.h);
            return d < hMax * 0.55 && hMin2 / hMax > 0.30;
          };
          // 取证仪表（v1.8.3）：原始检出数/被滤/被合并计数进 health——"同事在旁边没提醒"类漏报
          // 要先分清 视野外(原=1) / 分数不够(sS>0) / 去重合并(m>0) 三种死法（2026-12-15 faces=1 盲区实锤）
          let skipScore = 0, skipSize = 0, merged = 0, minS = 1, sE = 0;
          for (const f of dets) {
            if (f.score < minS) minS = f.score;
            if (f.score < getScoreThreshold()) { skipScore += 1; continue; } // 档位映射（见 getScoreThreshold）
            const bx = { x: f.x1 * scaleX, y: f.y1 * scaleY, width: f.w * scaleX, height: f.h * scaleY };
            if (bx.height < minH) { skipSize += 1; continue; }
            const cand = { x: bx.x + bx.width / 2, y: bx.y + bx.height / 2, h: bx.height, score: f.score };
            if (dedup.some((k) => iou(k.bx, bx) > 0.30 || sameOnePerson(k, cand))) { merged += 1; continue; }
            const pts = f.kps.map((p) => ({ x: p.x * scaleX, y: p.y * scaleY }));
            const yaw = facingOf5(pts);
            const pitch = pitchOf5(pts);
            dedup.push({ bx, x: cand.x, y: cand.y, h: cand.h, yaw, pitch, frontal: yaw <= 0.35 && pitch >= PITCH_MIN && pitch <= PITCH_MAX, score: f.score });
          }
          const faceCount = dedup.length;
          const centers = dedup; // 元素直接带 bx/x/y/yaw/score/liveness

          // 活体判定（v1.4.0）：每张脸一次 MiniFASNet 推理（128×128 WASM ~10ms/张），
          // 照片/海报/视频翻拍判 spoof。insufficient（脸太小/裁剪失败）不判——由各门自行决定宽容方向。
          for (const f of centers) {
            f.liveness = await livenessOf(video, f.bx, f.score);
            f.bm = boxMotionOf(f.bx); // v1.9.4：框内动静占比（活人证据备用信号）
          }

          // 座位高度学习：开保护后用画面里“最低的那张脸”学习你的座位线
          // （你是离摄像头最近、坐得最低的人；站着的人脸在画面更上方）。
          // 只学“够大”（≥20% 帧高 ≈ 1 米内）的脸——远处同事的小脸不该进你的座位线。
          // 学满 20 帧为止：mobilenet 每帧比 tiny 慢，按“camStartAt+8 秒”算窗口会
          // 一帧都没学到（2026-11-30 实锤），按帧数计不受推理耗时影响；
          // 30 秒硬上限兜底（一直没人入画就别无限期开着学习态）。
          // 2026-12-10：seatH 额外钉一个"本窗口见到过的最大脸"地板——你总是离摄像头最近的那张脸，
          // 取最低脸的框高会把 seatH 学小（YuNet 框比 ssd 更贴脸），座位线上移、站着的人反而漏判。
          // v1.0.5：去掉"启动头 30 秒"硬窗口——启动时人不在画面（自启/重启/离开）会让座位线
          // 永远学不到（2026-12-23 10:48 重启后 seatY=n 实锤）→ presence 被迫恒 true → 离开锁屏
          // 彻底失效。现在学满 20 帧才停：没学到就一直等用户入画再学（仍只认 ≥20% 帧高的大脸）。
          if (centers.length && learnFrames < 20) {
            // 已有座位线时只学"像你"的脸（≥0.75×seatH）：重启瞬间只有站着的同事入画，
            // 也不能让他改写座位线——否则你回座后反成"线上陌生人"（终审💭实 risk）
            const big = centers.filter((c) => c.bx.height >= (video.videoHeight || 480) * 0.2
              && (seatH === null || c.bx.height >= seatH * 0.75));
            if (big.length) {
              const lowest = big.reduce((a, b) => (b.y > a.y ? b : a), big[0]);
              const largest = big.reduce((a, b) => (b.bx.height > a.bx.height ? b : a), big[0]);
              seatY = seatY === null ? lowest.y : seatY * 0.85 + lowest.y * 0.15;
              const hSeed = Math.max(lowest.bx.height, largest.bx.height * 0.9);
              seatH = seatH === null ? hSeed : seatH * 0.85 + hSeed * 0.15;
              learnFrames += 1;
            }
          }

          // 陌生人判定（v1.4.0 朝向门 + 活体门）：别人的脸只有"朝向你的屏幕且是活体"才算——
          // 看窗外/看走廊/低头看手机/照片翻拍 → 不遮（2026-12-09/10 用户定案）。
          // 朝向 = YuNet 5 点几何（右眼/左眼/鼻尖距离比，自带归一化）：
          //   yaw   = |dist(鼻尖,右眼)-dist(鼻尖,左眼)| / (dist+dist)   0=正脸
          //   pitch = 眼-嘴竖直跨度 / 瞳距（低头单调缩小，口罩时嘴角为估点偏保守）
          // 身份豁免不变：最大脸=最近的你（永远不判）；唯一脸=座位带内视为你。
          const H = video.videoHeight || 480;
          const FW = video.videoWidth || 640;
          const hMin = H * 0.1; // ≥10% 帧高（≈2 米内）——2 米外的小脸看不清屏幕不算（⑥）
          // 贴边鬼框门（v1.8.4，08:26 实锤）：右缘鬼框 s≈0.23/insufficient/pitch 2.0+ 贴 PITCH_MAX
          // 过门，同位置稳定 10 秒+ 连环触发。框贴画面边缘（缘距边 <1.5% 帧宽/高）或出画 =
          // 不可能持续看屏的访客（真访客必然入画）→ 只在陌生人候选层丢弃：身份豁免/座位
          // 学习/presence 全不受影响，你的脸贴到画面底边也不会被误丢（最大脸豁免独立生效）。
          const edgeX = FW * 0.015, edgeY = H * 0.015;
          const nearEdge = (bx) => bx.x + bx.width + edgeX > FW || bx.x - edgeX < 0
            || bx.y + bx.height + edgeY > H || bx.y - edgeY < 0;
          const cands = [];
          let ownerPresent = false;
          const seatReady = seatY !== null && seatH !== null;
          let egoMoving = false; // 自我运动闸：你在大幅移动时本帧跳过陌生人判定（见下）
          if (centers.length >= 2) {
            const biggest = centers.reduce((a, b) => (b.bx.height > a.bx.height ? b : a), centers[0]);
            // 自我运动闸（v1.4.7，治 04:48 起身抖动误遮）：你的脸帧间位移 >0.35×脸高（按帧间隔归一）
            // = 你在起身/坐下/大幅移动——此刻的第二框极可能是你自己的检测残影，判定停一拍。
            // 你安坐看屏幕时（真同事来的场景）你的脸几乎不动，判定全速实时（寿命闸已拆，确认=3 帧）。
            const dtBig = Math.min(Math.max(Date.now() - (lastBiggest && lastBiggest.t || Date.now() - 300), 50), 600);
            if (lastBiggest && Date.now() - lastBiggest.t < 800) {
              const dBig = Math.hypot(biggest.x - lastBiggest.x, biggest.y - lastBiggest.y);
              egoMoving = dBig > 0.35 * biggest.bx.height * (dtBig / 300);
            }
            lastBiggest = { x: biggest.x, y: biggest.y, h: biggest.bx.height, t: Date.now() };
            for (const f of centers) {
              if (f === biggest) continue;       // 最大脸=最近的你（永远不遮，②）
              if (f.bx.height < hMin) continue;  // 太远的小脸看不清屏幕（⑥）
              // v1.0.6：贴边门只丢低分鬼框（08:26 实锤 s≈0.23）——2026-12-23 11:06 实锤：
              // 高分真脸（s=0.88~0.90 活体 real）贴画面上缘（框顶距边 16px）被误当鬼框丢，
              // 人还在盯着看却连续 sE=1 不提醒。高置信脸部贴边=人站得高/近，不能丢。
              if (nearEdge(f.bx) && f.score < 0.6) { sE += 1; continue; }
              if (!f.frontal) continue;          // 朝向门：转头/低头/极抬头没在看屏幕的不算（⑤⑦）
              // 主脸弱检出过滤（v1.4.7 立，v1.5.2 两修）：YuNet 对同一张脸会抖出第二个弱框
              // （椅背/衣领/反光诱发），贴着你的脸、明显更小、分数还低 → 直接丢弃。
              // 修1：原判据是相对分 f.score < 0.55×biggest.score，最大脸自己只有 0.24 时门槛塌到
              //   0.13，0.27 的飘框轻松混过 → 改绝对分 <0.5。
              // 修2：仅靠"贴得近"会误伤贴着你肩膀看屏幕的真人（他的框也是略小、分也偏低）→
              //   增加「框确有重叠」作为同脸证据（同脸鬼框必然与真框高度重叠；并排的两个人不会）。
              const dBiggest = Math.hypot(f.x - biggest.x, f.y - biggest.y);
              // 同脸伪框判据（v1.5.3 定稿）：三条同时成立才丢 —— ①离你的脸很近（中心距
              // < 0.9×你的框高）②明显更小（< 0.75×你的框高）③低分（< 0.5，活体根本没跑）。
              // 依据 2026-12-11 六次实测误触发（你头顶 100~180px 的伪框：h 是你 0.35~0.5 倍、
              // 分数 0.22~0.37）。不用 IoU/IoM：伪框贴你框边缘时两者都偏低（实测 IoU 0.08~0.14、
              // IoM 0.33~0.78 跨度太大，都会漏）；而"距离近"这一条天然排除了远处的真访客
              // （2 米外中心距 300px+），真同事与你的脸框大小也不会差到 3/4 以下。
              if (dBiggest < 0.9 * biggest.bx.height && f.bx.height < biggest.bx.height * 0.75
                  && f.score < 0.5) continue;
              // 活体门（v1.4.5）：只否决"全程 spoof"的照片（投票制，见 confirmTracks）。
              // insufficient（低分没跑活体/脸太小）照常进候选——那是 2~2.5 米访客的正常
              // 分数段（YuNet 分布低），v1.4.3 曾按"没验过活体"排除，实锤漏遮（访客看半天
              // 不遮，走近分数过线才遮）。
              const lv = f.liveness.status;
              if (!egoMoving) {
                cands.push({ x: f.x, y: f.y, h: f.bx.height, score: f.score, yaw: f.yaw, pitch: f.pitch, liveness: lv, bm: f.bm });
              }
            }
            ownerPresent = biggest.liveness.status === 'real';
          }
          // 单脸朝屏门（v1.3.2，2026-12-09 日志实锤：访客独自入画半小时 faces=1 全程漏遮）：
          // 你不在画面（被挡/出画/背对）时无法用"最大脸=你"区分身份，改四条件窄门：
          //   ① 头部朝向屏幕（yaw ≤ 0.35 且 pitch ≥ 0.45）
          //   ② 站定高度带：中心 y < seatY - 0.5×seatH（站着的同事头部比你的坐姿眼位高约
          //      0.5~0.9×seatH；你后仰/抬头只升 ~0.3~0.4×seatH——两姿态在带上分离，
          //      v1.12/v1.13 的后仰误遮被结构性排除）
          //   ③ 脸框明显小于你的坐姿脸（< 0.55×seatH：站远的同事脸小，凑近的你脸大）
          //   ④ 同位置持续 SOLO_STAY_MS=5000（防探头瞬晃）
          //   ⑤ 活体：spoof（照片翻拍）出局；insufficient（测不准）保留——宁可遮（安全优先）
          // 座位线未学到 → 不判（身份基准缺失）。阈值几何推算依据 2026-12-09 实测 seatY=771/seatH=373，⑧ 真机可调。
          if (centers.length === 1 && seatY !== null && seatH !== null) {
            const f = centers[0];
            const standTop = seatY - seatH * 0.5;
            // 座位带内的唯一脸 = 有人在座；活体真人同样算（座位带窄时兜底，防误锁）
            if (f.y > seatY - seatH * 0.5 && f.liveness.status === 'real') ownerPresent = true;
            // 几何门只看朝向/高度带/尺寸；活体改成 soloTrack 投票（同多脸路径——
            // 单帧 spoof 清零会让被误判成照片的真人永远凑不满 5 秒，2026-12-11 日志实锤）
            if (f.frontal && f.y < standTop && f.bx.height < seatH * 0.55 && f.bx.height >= hMin && (f.score >= 0.6 || !nearEdge(f.bx))) {
              const jumpLimit = Math.max(80, f.bx.height * 1.25);
              if (soloTrack && Math.hypot(soloTrack.x - f.x, soloTrack.y - f.y) <= jumpLimit) {
                soloTrack.x = f.x; soloTrack.y = f.y;
                soloTrack.last = Date.now();
              } else {
                soloTrack = { x: f.x, y: f.y, born: Date.now(), last: Date.now(), realVotes: 0, spoofVotes: 0 }; // 位置跳变=换人了：重新计时
              }
              if (f.liveness.status === 'real') soloTrack.realVotes += 1;
              if (f.liveness.status === 'spoof') soloTrack.spoofVotes += 1;
              if (soloTrack.spoofVotes >= 5 && soloTrack.realVotes === 0) { // v1.8.6 与多脸路径同步 5 票
                soloTrack = null; // 全程判翻拍、一票 real 都没有 = 纯照片，撤
              } else if (Date.now() - soloTrack.born >= SOLO_STAY_MS) {
                // 有过 real 票 = 活人证据，随候选带给轨迹确认（新轨迹不必重新等 real 票）
                const lvOut = soloTrack.realVotes >= 1 ? 'real' : f.liveness.status;
                // 候选携带 soloTrack.born：5 秒驻留已验证在场寿命，传导给 confirmTracks
                // 免得"单脸 5 秒 + 轨迹 2.5 秒"双重计时把真同事拖到 7.5 秒才遮
                cands.push({ x: f.x, y: f.y, h: f.bx.height, liveness: lvOut, born: soloTrack.born }); // 交给轨迹确认走统一触发管线
              }
            } else {
              soloTrack = null; // 脸在但出了门（不朝屏/不够高/尺寸不像站远者）：立即清零
            }
          } else if (centers.length === 0) {
            // 无人帧不清零：侧脸/低头同事的检出间隙不能把驻留计数打回零
            // 门内状态连续 2 秒不见面才重置；多脸帧立即清零（你回画后由多脸路径接管）
            if (soloTrack && Date.now() - soloTrack.last > 2000) soloTrack = null;
          } else {
            soloTrack = null; // 多脸：多脸路径接管
          }

          // 跨帧轨迹确认：误检框只闪 1~2 帧（窗边反光/窗帘褶皱），同位置连续 3 帧才认作真人
          const strangers = confirmTracks(cands, Date.now());

          // 误遮取证（2026-12-10 用户报"怎么开始有误遮盖了"）：一旦判出陌生人，
          // 把当帧每张脸的几何+分数+活体逐条写日志（纯数字，无图像），500ms 限频。
          // 从这条 [faces] 能直接看出是"同一张脸被检两次"还是"真有第二个人"。
          if (strangers >= 1 && Date.now() - lastFacesLog > 500) {
            lastFacesLog = Date.now();
            const desc = centers.map((f, i) => `#${i} x=${Math.round(f.x)} y=${Math.round(f.y)} h=${Math.round(f.bx.height)}`
              + ` s=${f.score.toFixed(2)} yaw=${f.yaw.toFixed(2)} pitch=${f.pitch.toFixed(2)}`
              + ` fr=${f.frontal ? 'Y' : 'N'} lv=${f.liveness.status} bm=${(f.bm || 0).toFixed(2)}`).join(' | ');
            ipcRenderer.send('detect-log', `[faces] n=${centers.length} strangers=${strangers} ${desc}`);
          }

          // presence（离开锁屏用）最终合成（v1.0.5）：
          //   · 座位线缺失（基准没学到）→ 仍按"有人"兜底（宁可不锁）
          //   · 连续 ≥2 帧检到人脸才算"有人"（单帧鬼框不再把离座计时清零）
          //   · 丢帧容忍：最近 5 秒确认过脸 → 算有人（转头/低头短暂丢检不误锁）
          //   · 连续 ≥2 帧局部动静（已扣全局亮度漂移）→ 算有人（低头看文件手/身体在动）
          faceRun = centers.length > 0 ? faceRun + 1 : 0;
          if (faceRun >= 2) lastPresenceAt = Date.now();
          const presence = !seatReady
            || faceRun >= 2
            || (Date.now() - lastPresenceAt < PRESENCE_GRACE_MS)
            || motionRun >= 2;
          sendDetect({ ok: true, faces: faceCount, strangers, ownerPresent, presence }); // 走 sendDetect：顺带复位断流计时；presence=座位有人（离开锁屏计时用）
          // 健康日志（5 秒限频）：活体分布一并记，排查"为什么不遮/为什么锁屏"时能直接看出活体是否在判
          if (Date.now() - lastHealthLog > 5000) {
            lastHealthLog = Date.now();
            const lv = { real: 0, spoof: 0, insufficient: 0, unavailable: 0 };
            for (const f of centers) lv[f.liveness && f.liveness.status in lv ? f.liveness.status : 'insufficient'] += 1;
            const lvStr = centers.length ? ` liveness=r${lv.real}/s${lv.spoof}/i${lv.insufficient}/u${lv.unavailable}` : '';
            ipcRenderer.send('detect-log', `health: seatY=${seatY === null ? 'n' : Math.round(seatY)} seatH=${seatH === null ? 'n' : Math.round(seatH)} faces=${centers.length} strangers=${strangers}${lvStr} raw=${dets.length} m=${merged} sS=${skipScore} sH=${skipSize} sE=${sE} pv=${lastPhotoN} mv=${motion ? 1 : 0} minS=${dets.length ? minS.toFixed(2) : 'n'}`);
          }
        } catch (err) {
          ipcRenderer.send('detect-log', 'loop fail: ' + String((err && (err.stack || err.message)) || err).slice(0, 300));
          sendDetect({ ok: false });
        } finally {
          busy = false;
        }
      }

      function getThreshold() {
        try { return (window.__settings && window.__settings.threshold) || 0.45; } catch { return 0.45; }
      }
      // 灵敏度滑条 → YuNet 置信度阈值：显式表。
      // （v1.4.5 校准：YuNet 分数分布整体低于旧 ssd_mobilenetv1——同一个 2~2.5 米访客，
      //   ssd 给 0.5~0.7，YuNet 只给 0.3~0.45。照搬旧档位数值=实际收紧，
      //   实锤：03:21 连用户自己的脸都只有 i2（score<0.45 没跑活体），访客看半天不遮。）
      function getScoreThreshold() {
        try {
          const t = getThreshold();
          if (t >= 0.55) return 0.45;   // 稳健
          if (t >= 0.4) return 0.35;    // 标准
          return 0.22;                  // 极灵敏
        } catch { return 0.35; }
      }
      function iou(a, b) {
        const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
        const x2 = Math.min(a.x + a.width, b.x + b.width), y2 = Math.min(a.y + a.height, b.y + b.height);
        const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
        // v1.5.2 修：原写 a.area/b.area，但传入的框只有 {x,y,width,height} —— area 恒 undefined
        // → 分母 NaN → 返回 NaN → `NaN > 0.30` 永远 false → 这道 IoU 去重从未生效过
        // （同脸二检只剩 sameOnePerson 一条腿兜着）。改按宽高算面积。
        return inter / (a.width * a.height + b.width * b.height - inter + 1e-6);
      }

      // 陌生人跨帧轨迹：误检框一闪而过，真人会稳定在同一区域（3 帧命中）。
      // v1.3.0：意图信号由朝向门承担（看窗外的人永远进不了候选），
      // v1.18 的 2.5 秒在场寿命闸随之取消——朝屏即快遮（用户令：实时优先）。
      let tracks = [];
      function confirmTracks(cands, now) {
        const pool = tracks.slice();
        const next = [];
        let ok = 0;
        let photoN = 0; // 本帧被照片否决的轨迹数（health pv= 取证：门在吃鬼框的直接证据）
        for (const c of cands) {
          let bi = -1, bestD = Infinity;
          for (let i = 0; i < pool.length; i++) {
            const d = Math.hypot(pool[i].x - c.x, pool[i].y - c.y);
            if (d < bestD) { bestD = d; bi = i; }
          }
          // 匹配半径按帧间隔归一（深审🟡2）：dt ∈[50,600]ms 映射 ×0.17~2.0，下限 80px 保底
          const cand = bi >= 0 ? pool[bi] : null;
          const dtFactor = cand ? Math.min(Math.max(now - (cand.last || now - 300), 50), 600) / 300 : 1;
          const limit = Math.max(80, c.h * 1.25 * dtFactor);
          if (bi >= 0 && bestD <= limit) {
            const t = pool.splice(bi, 1)[0];
            const dt = Math.min(Math.max(now - (t.last || now - 300), 50), 1500);
            const moved = Math.hypot(c.x - t.x, c.y - t.y);
            if (moved > c.h * 0.5 * (dt / 300)) t.moveUntil = now + 1000; // 行走速度按帧间隔归一：基准 0.5×脸高/300ms（深审🟡2）
            const walking = now < (t.moveUntil || 0); // 1 秒内有过行走位移 = 横穿，即使朝屏也不算；停下 1 秒后解锁
            t.x = c.x; t.y = c.y; t.h = c.h; t.hits += 1; t.last = now;
            if (c.born && (t.born || now) > c.born) t.born = c.born; // 单脸驻留寿命传导（见 solo 候选）
            // 活体投票（v1.4.4）：轨迹聚合 real/spoof 票。有 real 票=活人（单帧误判翻拍不否决）；
            // 全程 spoof（≥5 票 0 real）=纯照片/景物 → 永不计数。v1.8.6 从 3 票提至 5 票：
            // 活体地板降到 0.22 后远距真访客也进投票池，多给两帧窗口出首张 real 票防误杀。
            if (c.liveness === 'real') t.realVotes = (t.realVotes || 0) + 1;
            if (c.liveness === 'spoof') t.spoofVotes = (t.spoofVotes || 0) + 1;
            // v1.9.4：框内有像素动静的帧数（真人在动的活人证据——活体模型对侧脸/斜眼常误判 spoof）
            if ((c.bm || 0) >= BOX_MOTION_MIN) t.bmHits = (t.bmHits || 0) + 1;
            next.push(t);
            // 活人证据门（v1.9.0）：判过 spoof 且无 real 票 = 嫌疑照片/静物，永不计数。
            // 旧"5 票照片否决"有 3~5 帧空窗——否决生效前轨迹已经 strangers=1 计分触发
            // （01:12 误报实锤：鬼框 spoof 连续，hits=3 时 votes 才 3<5 → 直接触发）。
            // insufficient（活体没跑成：脸太小/裁剪失败）→ 宁遮放行（v1.4.5 教训，2.5 米访客
            // 正常分数段，D36 回归守着）；有 real 票 = 活人证据照常实时触发。
            // v1.9.4：加一条活人证据——框内像素动静（bmHits≥2）。活体模型对侧脸/斜眼看屏幕的
            // 真人常误判 spoof（15:33 实锤：你右侧同排那张脸 23/23 帧 spoof 被本门挡掉）；
            // 照片/静物鬼框整块不动（bm≈0），这条放行不了它。
            const human = (t.realVotes || 0) >= 1 || (t.spoofVotes || 0) === 0 || (t.bmHits || 0) >= 2;
            if (!human) photoN += 1; // pv= 取证：判过 spoof 且无 real 票的轨迹数（门吃照片/静物的直接证据）
            // 计数=3 帧确认（寿命闸 v1.4.7 已拆——用户重申实时要求；误遮改由主脸弱检出过滤
            // + 自我运动闸在候选层拦截，不再拿时间换安全）
            if (t.hits >= 3 && !walking && human) ok += 1;
          } else {
            next.push({ x: c.x, y: c.y, h: c.h, hits: 1, born: c.born || now, last: now, moveUntil: 0,
              realVotes: c.liveness === 'real' ? 1 : 0, spoofVotes: c.liveness === 'spoof' ? 1 : 0,
              bmHits: (c.bm || 0) >= BOX_MOTION_MIN ? 1 : 0 });
          }
        }
        // 轨迹保留 3 秒：检出率低的人（侧脸）孤立单帧也能跨帧累计满 3 次；
        // 反光鬼框若持续 3 帧也会被认——mobilenet 对反光的误检框率远低于 tiny，且均为 <2 帧闪现
        for (const t of tracks) if (!next.includes(t) && now - t.last < 3000) next.push(t);
        tracks = next;
        lastPhotoN = photoN;
        return ok;
      }

      let seatY = null;   // 你坐着时脸中心的高度线（像素）：单脸朝屏门的高度带基准
      let seatH = null;   // 你坐着时脸框高度（像素）：单脸门尺寸闸基准
      let learnFrames = 0; // 已学习的座位线帧数（学满 20 帧为止）
      let soloTrack = null; // 单脸朝屏门的驻留轨迹（v1.4.5 补回声明——v1.4.4 起丢失，非严格模式靠
      //   隐式全局侥幸不崩：启动首帧若恰为无人帧则读未声明变量 ReferenceError，检测循环每帧崩溃，
      //   presence/判定全废，离开锁屏 30 秒误锁。已加 'use strict'，此类 bug 此后 harness 第一时间爆）
      const SOLO_STAY_MS = 5000; // 单脸朝屏门：独自入画需同位置持续满 5 秒（防探头瞬晃）

      // 启动即预载模型，尽早暴露权重路径问题（不占摄像头）
      await ensureModel();
    } catch (err) {
      ipcRenderer.send('detect-log', 'fatal: ' + (err && err.message));
    }
  })();
})();
