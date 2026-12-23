// 防窥卫士 AntiPeek — 主进程
// 纯本地：摄像头画面只在内存里逐帧判定，不落盘、不上传、无任何网络请求。
const { app, BrowserWindow, Tray, Menu, ipcMain, screen, nativeImage, session, powerMonitor, shell } = require('electron');
const { Worker } = require('worker_threads');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');

const SELFTEST = process.argv.includes('--selftest');
const NO_AUTO_PROTECT = process.argv.includes('--no-autostart'); // 测试/诊断用：禁止启动自动开保护（[--autostart] 旧开关保留兼容）
const SHIELD_UP = process.argv.includes('--shieldup');           // 诊断用：启动即挂遮罩 2 分钟（看样式）
const APP_VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version; } catch { return '?'; } })();

// ---------- 日志（userData\antipeek.log；每次启动重写，上一会话留作 .prev.log） ----------
const LOG_FILE = () => path.join(app.getPath('userData'), 'antipeek.log');
function log(...args) {
  const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  console.log(line);
  try { fs.appendFileSync(LOG_FILE(), new Date().toISOString().slice(11, 19) + ' ' + line + '\n'); } catch {}
}
function startNewLog() {
  try {
    const cur = LOG_FILE();
    if (fs.existsSync(cur)) fs.copyFileSync(cur, cur.replace(/\.log$/, '.prev.log'));
    fs.writeFileSync(cur, '=== AntiPeek 启动 ' + new Date().toISOString() + ' v' + APP_VERSION + ' ===\n');
  } catch {}
}

// ---------- 设置 ----------
const DEFAULTS = {
  threshold: 0.45,       // 人脸判定阈值（越小越灵敏），默认=标准档
  restoreSec: 3,         // 画面恢复安全后持续这么久才解除遮罩（按真实时长计时；2026-12-08 用户定 3 秒）
  cameraFailProtect: true, // 摄像头断流时遮屏（fail closed）
  autostart: false,
  running: false,
  myFace: [],            // （已弃用：新判定不再依赖脸库；字段保留兼容旧设置文件）
  quiet: { on: false, start: '22:00', end: '07:00' }, // 定时关闭时间段（支持跨午夜）
  leaveLock: { on: true, minutes: 5 }, // 离开自动锁屏：座位上持续没有脸 → 到点锁屏（屏风同款语义）
  updateCheck: true,   // 检查更新（唯一联网行为：拉发布平台的最新版本号+说明；关掉=完全离线）
  alertText: '',       // 自定义提醒文字（空=默认「有人正在朝向你的屏幕」）
  snowBurst: true,     // 触发瞬间全屏雪暴 2~3 秒再收敛回顶部落雪
  snowIntensify: true, // 雪势随注视时长三档增强（0/5/15 秒）
  cameraPreview: true,  // 保护界面是否显示摄像头实时画面（续修10 默认开：默认页是设置页本身不显示画面）
  snowTheme: 'auto',   // 雪色主题：auto=按今日天气 | white | gold | pink | blue
  weatherCity: '',      // 按天气主题用的城市（空=不查天气，用白色）
};
const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');
let settings = { ...DEFAULTS };
function loadSettings() {
  let parsed = {};
  try {
    // 剥掉 BOM：外部工具（PowerShell 5.1 UTF8）改写此文件会带 BOM，JSON.parse 会炸
    parsed = JSON.parse(fs.readFileSync(settingsPath(), 'utf-8').replace(/^\uFEFF/, ''));
    settings = { ...DEFAULTS, ...parsed };
  } catch (e) {
    if (e instanceof SyntaxError) {
      // 文件损坏：留一份副本便于事后恢复
      try { fs.copyFileSync(settingsPath(), settingsPath().replace(/\.json$/, '.corrupt-' + Date.now() + '.json')); } catch {}
      log('settings.json 解析失败，已备份并回落默认值: ' + e.message);
    }
    settings = { ...DEFAULTS };
  }
  settings.running = false; // 启动一律不自动开保护；UI 以 state 广播为准，防"第一次点开启无效"
  // 旧版阈值档位迁移（v1.5.2 补实现 —— 注释写了很久但代码一直没做，老用户 0.65 会被静默降到 0.45）：
  // 老刻度 0.65(稳健)/0.5(标准) → 新档位 0.6/0.45
  if (settings.threshold === 0.65) settings.threshold = 0.6;
  else if (settings.threshold === 0.5) settings.threshold = 0.45;
  // 阈值合法域 = 连续区间 [0.25, 0.6]，与 settings:update 同一规则（深审 M7 双实现不一致已统一）
  if (!(settings.threshold >= 0.25 && settings.threshold <= 0.6)) settings.threshold = 0.45;
  // myFace 已弃用：仅在旧设置文件里存在时保留，不再给新用户造一个空数组
  if (typeof settings.restoreSec !== 'number' || !(settings.restoreSec >= 0.5 && settings.restoreSec <= 3)) settings.restoreSec = DEFAULTS.restoreSec;
  if (typeof settings.cameraFailProtect !== 'boolean') settings.cameraFailProtect = DEFAULTS.cameraFailProtect;
  // 定时关闭时段：逐键校验（外部手改配置文件写坏也不至于整块失效）
  if (!settings.quiet || typeof settings.quiet !== 'object') settings.quiet = { ...DEFAULTS.quiet };
  if (typeof settings.quiet.on !== 'boolean') settings.quiet.on = false;
  for (const k of ['start', 'end']) {
    if (typeof settings.quiet[k] !== 'string' || !/^\d{2}:\d{2}$/.test(settings.quiet[k])) settings.quiet[k] = DEFAULTS.quiet[k];
  }
  // 离开自动锁屏：只认「座位上没有脸」的时长（屏风 absenceLock/absenceLockMin 同语义）
  if (!settings.leaveLock || typeof settings.leaveLock !== 'object') settings.leaveLock = { ...DEFAULTS.leaveLock };
  if (typeof settings.leaveLock.on !== 'boolean') settings.leaveLock.on = DEFAULTS.leaveLock.on;
  const lm = Number(settings.leaveLock.minutes);
  settings.leaveLock.minutes = Number.isFinite(lm) && lm >= 0.0833 && lm <= 60 ? lm : DEFAULTS.leaveLock.minutes;
  if (typeof settings.updateCheck !== 'boolean') settings.updateCheck = DEFAULTS.updateCheck;
  if (typeof settings.alertText !== 'string') settings.alertText = DEFAULTS.alertText;
  if (typeof settings.snowBurst !== 'boolean') settings.snowBurst = DEFAULTS.snowBurst;
  if (typeof settings.snowIntensify !== 'boolean') settings.snowIntensify = DEFAULTS.snowIntensify;
  if (typeof settings.cameraPreview !== 'boolean') settings.cameraPreview = DEFAULTS.cameraPreview;
  // 续修10：cameraPreview 语义从"是否处于摄像头页"改为"保护界面里显示实时画面"（默认开）；
  // 旧版每次回设置页都会把 cameraPreview 写成 false —— 升级时一次性复位成 true
  if (!settings.cameraPreviewV2) { settings.cameraPreview = true; settings.cameraPreviewV2 = true; try { saveSettings(); } catch {} }
  if (!['auto', 'white', 'gold', 'pink', 'blue'].includes(settings.snowTheme)) settings.snowTheme = 'auto';
  if (typeof settings.weatherCity !== 'string') settings.weatherCity = '';
  if (!settings.weather || typeof settings.weather !== 'object') settings.weather = null;

}
function saveSettings() {
  try {
    const { running, myFace, ...rest } = settings; // running 是运行态；myFace 已弃用 —— 都不落盘
    const tmp = settingsPath() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rest, null, 2));
    fs.renameSync(tmp, settingsPath()); // 原子替换：写一半被杀也不会留下坏文件
  } catch (e) { log('saveSettings failed: ' + (e && e.message)); }
}

// ---------- 运行状态 ----------
const state = {
  running: false,        // 保护开关（用户控制）
  shieldVisible: false,
  faceCount: 0,          // 陌生面孔数
  faceTotal: 0,          // 画面里检出的脸总数（含已过滤后的）
  lastReason: '',
  detectorDead: false,   // 模型/摄像头起不来时置位，UI 显示"检测不可用"
  suspended: false,      // 判定挂起中（锁屏 / 定时关闭时段）：摄像头已让出
  suspendedBy: '',       // 'lock' | 'quiet'
  suspendText: '',       // 挂起原因（给 UI 显示）
  update: null,          // 检查更新结果 { available, latest, current, notes, url, failed, manual }
};
let isQuitting = false;
let lastFrameAt = 0;         // 最近一次成功取帧时间（0 = 还没收到过任何帧）
let startedAt = 0;           // 本次开启保护的时刻（lastFrameAt=0 时以它计断流）
let gazeScore = 0;       // 陌生脸朝屏的衰减计分：朝屏帧 +2（上限 6）、安全帧 -0.5；≥3 触发（非对称衰减容忍间歇漏检）

let lastStrangerAt = 0;  // 最后一次见到陌生人的时刻（遮罩依据它保持 settings.restoreSec 秒；2026-12-08 用户令：拆掉 10 秒地板，恢复滑条接管，默认 3 秒）
let camGraceUntil = 0;       // 解锁/唤醒后的断流宽限（系统会短暂切断摄像头，等它恢复）
let pendingRearm = false;    // 渲染进程崩溃重载后，等模型就绪再自动恢复保护
let tickStateAt = 0;           // faceCount 节流广播时间戳
let updateChecking = false;    // 手动检查更新进行中（v1.0.5：UI 按钮"检查中…"能复位）
const suspendSources = new Set(); // 挂起来源集合：锁屏与定时关闭可重叠，全部解除才真恢复
let absenceSince = 0;        // 座位"没有脸"的起始时刻（0 = 此刻有人在 / 未计时）
let lockInFlight = false;
let lastCameraStoppedAt = 0; // 渲染端最近一次『摄像头已让出』时刻（离开锁屏的先让出后锁依据）
let strangerSince = 0;  // 当前这轮陌生人注视的起点（雪势三档计时用）
let lastSnowLevel = 0;  // 最近推给遮罩窗的雪势档位（0/1/2）
let lastBurstAt = 0;    // 最近一次全屏雪暴时刻（持续注视连爆间隔用）
let snowThemeResolved = 'white'; // 当前生效的雪色主题（auto 解析后）
let weatherDesc = '';   // 今日天气描述（设置面板提示用）
let weatherState = 'idle'; // idle | loading | ok | error（UI 提示用）
let weatherErr = '';       // 天气获取失败原因（UI 提示用）
let themeRetryTimer = null; // 天气获取失败后的 30 秒重试定时器
let weatherFailCount = 0;   // 天气连续获取失败次数（短重试最多 2 次，避免离线时空转）
const CAMERA_STALE_MS = 3000;
// ---------- 主控窗 ----------
let mainWin = null;
function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1160, height: 720,
    frame: false, transparent: true,
    // 固定尺寸不可拖拽：源画质不被窗口缩放破坏（尺寸由摄像头真实分辨率 1:1 换算，见 cam:info）
    resizable: false, fullscreenable: false,
    show: false,
    backgroundColor: '#00000000',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    // webSecurity:false：允许渲染进程 fetch 本地 file:// 模型权重（纯本地离线应用，无远程内容）
    // backgroundThrottling:false：窗口藏进托盘后检测循环不被节流（这是常态运行形态）
    webPreferences: { nodeIntegration: true, contextIsolation: false, webSecurity: false, backgroundThrottling: false },
  });
  mainWin.setMenuBarVisibility(false);
  mainWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWin.webContents.on('console-message', (_e, _lvl, message, line, sourceId) => {
    log('[renderer] ' + (sourceId ? path.basename(sourceId) + ':' + line + ' ' : '') + message);
  });
  mainWin.webContents.on('render-process-gone', (_e, details) => {
    log('[renderer GONE] ' + JSON.stringify(details));
    if (isQuitting || details.reason === 'clean-exit') return;
    // 检测器随渲染进程一起没了：先收遮罩、停保护，重载页面，模型就绪后再自动恢复保护
    if (state.running) pendingRearm = true;
    state.running = false;
    gazeScore = 0;
    hideShield();
    setTimeout(() => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.reload(); }, 500);
  });
  mainWin.webContents.on('did-finish-load', () => {
    sendState(); // 启动/重载后把当前状态同步给界面
    // 续修11：启动默认开保护 → 页面（重）加载完若保护应在跑，补发 control-on 兜底（消息早于 detector.js 注册会丢）
    if (state.running && !state.suspended) mainWin.webContents.send('control', { on: true, threshold: settings.threshold });
  });
  mainWin.webContents.on('will-navigate', (e) => e.preventDefault());
  mainWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // 点关闭 = 藏进托盘，不退出
  // × = 收进右侧托盘（v1.8.9 定稿：背景应用只有托盘图标，左侧不出现窗口按钮——
  // v1.8.8 曾改最小化导致左侧出现无法取消的按钮，用户实锤回退）。退出走托盘菜单"退出"。
  mainWin.on('close', (e) => { if (!isQuitting) { e.preventDefault(); mainWin.hide(); } });
  mainWin.once('ready-to-show', () => { if (!SELFTEST) mainWin.show(); });
}

// ---------- 全屏遮罩窗（每块屏一块） ----------
// 玻璃底 = 遮罩瞬间的桌面截图，轻度模糊（blur≈10px）+ 亮度归一：
// 通透到能看清窗口轮廓，但文字不可读。亮度由截图自带的平均亮度反向补偿，
// 亮屏/暗屏下观感落在同一档，不再忽明忽暗。抓图失败时用固定深色底兜底。
const shields = new Map();
let shieldSeq = 0;
const MARQUEE_MIN_VISIBLE_MS = 2000; // 跑马灯最小驻留：检出间歇/恢复延迟不能让灯跟着帧闪
let shieldShownAt = 0;             // 灯亮起时刻（最小驻留计算用）
let shieldHideTimer = null;        // 延迟隐藏定时器
function ensureShields() {
  const displays = screen.getAllDisplays();
  const want = new Set(displays.map((d) => d.id));
  for (const [id, win] of shields) if (!want.has(id)) { win.destroy(); shields.delete(id); }
  const marquee = true; // 唯一形态：全屏透明+点击穿透（毛玻璃形态已下线，2026-12-12 用户令）
  for (const d of displays) {
    if (shields.has(d.id)) continue;
    const win = new BrowserWindow({
      x: d.bounds.x, y: d.bounds.y,
      width: d.bounds.width, height: d.bounds.height,
      frame: false, show: false, skipTaskbar: true,
      alwaysOnTop: true, fullscreen: false, /* Windows 上 transparent+fullscreen 组合不渲染（预览不可见根因，v1.7.1 修）——bounds 已覆盖全屏 */
      focusable: !marquee,            // 跑马灯不抢焦点
      transparent: marquee,           // 透明窗体只在创建时定，改样式须重建（rebuildShields）
      hasShadow: !marquee,
      backgroundColor: marquee ? '#00000000' : '#0b0f18',
      webPreferences: { nodeIntegration: true, contextIsolation: false },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setMenuBarVisibility(false);
    if (marquee) {
      // 纯装饰全穿透：不带 forward —— forward 只转发鼠标移动，点击会被这层全屏透明窗吞掉，
      // 灯亮着时主窗所有按钮都点不动（2026-12-12 用户实锤"只有很小的角落能关"）
      win.setIgnoreMouseEvents(true);
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.webContents.on('did-finish-load', () => {
      if (state.shieldVisible) {
        win.webContents.send('shield-reason', state.lastReason);
        win.webContents.send('shield-config', { text: settings.alertText, burst: settings.snowBurst });
        win.webContents.send('shield-theme', snowThemeResolved);
        if ((state.lastReason === 'peeper' || state.lastReason === 'preview') && settings.snowBurst) win.webContents.send('shield-burst');
        win.webContents.send('shield-intensity', lastSnowLevel);
      }
    });
    win.webContents.on('render-process-gone', (_e, details) => {
      // 只重建出问题的这一块，其它屏的遮罩不受影响
      log('shield renderer gone: ' + JSON.stringify(details));
      if (isQuitting || details.reason === 'clean-exit' || !shields.has(d.id)) return;
      shields.delete(d.id);
      if (!win.isDestroyed()) win.destroy();
      if (state.shieldVisible) { state.shieldVisible = false; showShield(state.lastReason); }
    });
    win.loadFile(path.join(__dirname, 'renderer', 'shield.html'));
    shields.set(d.id, win);
    if (state.shieldVisible) win.show();
  }
}
function rebuildShields() {
  // 显示器位置/分辨率变化/触发形态切换：推倒重建，保持可见状态
  const vis = state.shieldVisible;
  const reason = state.lastReason;
  for (const win of [...shields.values()]) win.destroy();
  shields.clear();
  // 先复位可见标志再走完整 showShield：直接 reveal 会跳过首次显示初始化路径（历史实锤：形态切换后全屏死块）

  state.shieldVisible = false;
  ensureShields();
  if (vis) showShield(reason || 'peeper');
}

function broadcastShields(ch, payload) {
  for (const win of shields.values()) if (!win.isDestroyed()) win.webContents.send(ch, payload);
}

// ---------- 雪色主题（v1.0.4：按今日天气自动换色，open-meteo 免费接口） ----------
const SNOW_THEMES = ['auto', 'white', 'gold', 'pink', 'blue'];
function weatherText(code) {
  if (code === 0) return '晴';
  if (code === 1) return '晴间多云';
  if (code === 2) return '多云';
  if (code === 3) return '阴';
  if (code === 45 || code === 48) return '雾';
  if (code >= 51 && code <= 57) return '毛毛雨';
  if (code >= 61 && code <= 67) return '雨';
  if (code >= 71 && code <= 77) return '雪';
  if (code >= 80 && code <= 82) return '阵雨';
  if (code === 85 || code === 86) return '阵雪';
  if (code >= 95) return '雷暴';
  return '多云';
}
function weatherToTheme(code) {
  if (code >= 71 && code <= 77 || code === 85 || code === 86) return 'white'; // 雪 → 冰雪白
  if (code === 0 || code === 1) return 'gold'; // 晴 → 晨光金
  if (code === 2 || code === 3) return 'pink'; // 多云/阴 → 樱粉柔光
  return 'blue'; // 雨/雾/雷暴 → 雨夜蓝
}
function applySnowTheme(name) {
  snowThemeResolved = name || 'white';
  broadcastShields('shield-theme', snowThemeResolved);
}
async function refreshSnowTheme(force) {
  const mode = settings.snowTheme || 'auto';
  if (mode !== 'auto') { weatherDesc = ''; weatherErr = ''; weatherState = 'idle'; applySnowTheme(mode); sendState(); return; }
  const city = String(settings.weatherCity || '').trim();
  if (!city) { weatherDesc = ''; weatherErr = ''; weatherState = 'idle'; applySnowTheme('white'); sendState(); return; }
  const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const cache = settings.weather;
  if (!force && cache && cache.date === today && cache.city === city && typeof cache.code === 'number') {
    weatherDesc = weatherText(cache.code);
    weatherErr = '';
    weatherFailCount = 0; // 命中缓存=成功，清零失败计数
    weatherState = 'ok';
    applySnowTheme(weatherToTheme(cache.code));
    sendState();
    return;
  }
  weatherState = 'loading'; weatherDesc = ''; weatherErr = ''; sendState();
  try {
    const gr = await fetch('https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(city) + '&count=1&language=zh', { signal: AbortSignal.timeout(15000) });
    const gj = await gr.json();
    const loc = gj && gj.results && gj.results[0];
    if (!loc) { weatherDesc = ''; weatherErr = '未找到该城市'; weatherState = 'error'; applySnowTheme('white'); sendState(); return; }
    const fr = await fetch('https://api.open-meteo.com/v1/forecast?latitude=' + loc.latitude + '&longitude=' + loc.longitude + '&current=weather_code&timezone=auto', { signal: AbortSignal.timeout(15000) });
    const fj = await fr.json();
    const code = fj && fj.current && typeof fj.current.weather_code === 'number' ? fj.current.weather_code : null;
    if (code === null) { weatherDesc = ''; weatherErr = '天气数据异常'; weatherState = 'error'; applySnowTheme('white'); sendState(); return; }
    settings.weather = { date: today, city, code };
    saveSettings();
    weatherFailCount = 0; // 成功清零失败计数
    weatherDesc = weatherText(code);
    weatherErr = '';
    weatherState = 'ok';
    applySnowTheme(weatherToTheme(code));
    log('[theme] 今日天气 ' + weatherDesc + ' → 雪色 ' + snowThemeResolved);
    sendState();
  } catch (e) {
    log('[theme] 天气获取失败：' + (e && e.message));
    weatherDesc = ''; weatherState = 'error';
    weatherErr = (e && e.name === 'TimeoutError') ? '请求超时' : '网络不可达';
    applySnowTheme('white'); sendState();
    // 网络抖动/超时：30 秒后重试一次（同一时间只挂一个重试）；连续失败 3 次后停掉短重试，
    // 只留 30 分钟周期复查——否则离线时每 30 秒空转一次请求
    weatherFailCount += 1;
    if (weatherFailCount < 3 && !themeRetryTimer) themeRetryTimer = setTimeout(() => {
      themeRetryTimer = null;
      if (weatherFailCount < 3 && settings.snowTheme === 'auto' && settings.weatherCity) refreshSnowTheme().catch(() => {});
    }, 30000);
  }
}

function showShield(reason) {
  const first = !state.shieldVisible;
  if (first) ensureShields();
  // 灯又要亮了：取消挂起的淡出定时器（避免"刚亮又被上一轮的隐藏收走"）
  if (shieldHideTimer) { clearTimeout(shieldHideTimer); shieldHideTimer = null; }
  if (!state.shieldVisible) shieldShownAt = Date.now();
  state.shieldVisible = true;
  state.lastReason = reason;
  const seq = ++shieldSeq;
  for (const win of shields.values()) {
    if (win.isDestroyed()) continue;
    win.webContents.send('shield-reason', state.lastReason);
    win.webContents.send('shield-config', { text: settings.alertText, burst: settings.snowBurst });
    win.webContents.send('shield-theme', snowThemeResolved);
    win.webContents.send('shield-fade', false); // 复位上次 hide 留下的淡出类：不清掉灯亮着也是全透明（预览不可见根因，v1.8.1 修）
    if (!win.isVisible()) win.show();
  }
  log('[shield] show reason=' + reason + ' wins=' + shields.size);
  // v1.0.3：peeper/preview 触发瞬间全屏雪暴（可关）；camera 灯不喷雪
  if ((reason === 'peeper' || reason === 'preview') && settings.snowBurst) { lastBurstAt = Date.now(); broadcastShields('shield-burst'); }
  sendState();
}
function hideShield() {
  state.shieldVisible = false;
  const doHide = () => {
    shieldHideTimer = null;
    if (state.shieldVisible) return; // 等待期间又被触发 → 灯留着
    log('[shield] hide');
    for (const win of shields.values()) if (!win.isDestroyed() && win.isVisible()) win.hide();
  };
  // 最小驻留 2 秒 + 淡出 260ms：检出间歇/恢复延迟不能让灯跟着帧闪（v1.5.3 用户实锤）
  const remain = MARQUEE_MIN_VISIBLE_MS - (Date.now() - shieldShownAt);
  for (const win of shields.values()) {
    if (!win.isDestroyed() && win.isVisible()) win.webContents.send('shield-fade', true);
  }
  if (shieldHideTimer) clearTimeout(shieldHideTimer);
  shieldHideTimer = setTimeout(doHide, Math.max(0, remain) + 260);
  sendState();
}

// ---------- 托盘 ----------
// Windows 上持久 setContextMenu 会吞掉左键：点一下直接弹菜单，'click' 事件不再触发
// （这正是"左键点托盘没反应"的根因）。改为：左键=打开主界面，右键=当场弹菜单，
// 菜单每次右键时现建，标签永远反映当前状态，不再需要随状态到处重建。
let tray = null;
let trayIconNormal = null;
function createTray() {
  trayIconNormal = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.png')).resize({ width: 32, height: 32 });
  tray = new Tray(trayIconNormal);
  tray.on('click', showMainWindow);
  tray.on('right-click', () => tray.popUpContextMenu(trayMenu()));
  applyTrayLook();
}
// 悬停文字同步（含新版本提示）
function applyTrayLook() {
  if (!tray) return;
  tray.setToolTip('防窥卫士 · 左键打开主界面，右键菜单'
    + (state.update && state.update.available ? ' · 新版本 v' + state.update.latest + ' 可用' : ''));
}
function trayMenu() {
  return Menu.buildFromTemplate([
    { label: state.running ? '停止保护' : '开启保护', click: () => setRunning(!state.running) },
    { type: 'separator' },
    { label: '主界面', click: showMainWindow },
    { label: '设置', click: () => { showMainWindow(); if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('ui:open-settings'); } },
    { label: '开机自启', type: 'checkbox', checked: settings.autostart, click: (mi) => setAutostart(mi.checked) },
    { type: 'separator' },
    { label: '退出', click: quitAll },
  ]);
}
function showMainWindow() {
  if (!mainWin || mainWin.isDestroyed()) { log('主界面窗口不存在，无法显示'); return; }
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
  log('托盘左键/菜单 → 显示主界面');
}

// ---------- 状态流转 ----------
function setRunning(on) {
  state.running = on;
  // 全量复位：快速停-开不留脏状态
  gazeScore = 0; lastStrangerAt = 0;
  if (on) {
    startedAt = Date.now(); lastFrameAt = 0;
    camGraceUntil = Date.now() + 8000; // 冷启动宽限：模型加载+摄像头启动可超 3 秒，别立刻 fail-closed（深审🟡5）
  }
  else {
    state.suspended = false; state.suspendedBy = ''; state.suspendText = ''; // 保护总开关关掉时挂起一并清除
    suspendSources.clear(); // v1.9.6：来源账一并清——否则残留来源在下次挂起后把解锁卡成永久挂起（02:10:32 实锤）
    hideShield();
  }
  saveSettings();
  mainWin && mainWin.webContents.send('control', { on, threshold: settings.threshold });
  sendState();
}
function setAutostart(on) {
  settings.autostart = on;
  saveSettings();
  // 直接写 HKCU Run 键（v1.8.9）：Electron setLoginItemSettings 在 exe 换目录后不重写旧值（实测遗留旧路径），
  // 自愈必须完全掌控路径。portable 单文件 exe 的启动路径在 PORTABLE_EXECUTABLE_FILE，其余用 process.execPath。
  const exePath = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
  const runKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  const data = process.defaultApp ? '\\"' + exePath + '\\" \\"' + app.getAppPath() + '\\"' : '\\"' + exePath + '\\"';
  try {
    if (on) exec('reg add "' + runKey + '" /v "AntiPeek" /t REG_SZ /d "' + data + '" /f', () => {});
    else exec('reg delete "' + runKey + '" /v "AntiPeek" /f', () => {});
  } catch {}
  sendState();
}
function quitAll() {
  isQuitting = true;
  hideShield();
  app.quit();
}
app.on('before-quit', () => {
  isQuitting = true;
  if (engineWorker) { try { engineWorker.terminate(); } catch {} }
});

// 解锁/唤醒回来：复位计分并给摄像头 8 秒宽限，同时通知检测端立即重连
function onSessionBack(why) {
  gazeScore = 0;
  absenceSince = 0; // 睡眠/解锁期间不累计离座时长（否则回来首帧没脸会拿旧计时直接误锁）
  camGraceUntil = Date.now() + 8000;
  log(why + ': 摄像头宽限 8 秒，并通知检测端重连');
  if (state.suspended && state.suspendedBy === 'lock') resumeDetection('lock'); // 锁屏挂起 → 解锁即恢复
  if (pendingAutoStart) { pendingAutoStart = false; log('已解锁（事件）→ 自动开启保护'); setRunning(true); }
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('detector:reconnect');
  sendState();
}

// ---------- 挂起 / 恢复（锁屏、定时关闭时段共用）----------
// 挂起 = 关掉摄像头流把设备让出去（Windows Hello 锁屏人脸解锁要抢摄像头），
// 同时收遮罩、停判定；恢复 = 摄像头重新拉起，重新学习座位线。
function suspendDetection(by, text) {
  if (state.suspended) { suspendSources.add(by); return; } // 重叠挂起：只登记来源
  if (!state.running) return;
  // v1.9.6：走到这里说明挂起此前已被解除（保护开关切换/临时接管/quiet 边沿），来源集合里
  // 只可能剩脏账——02:10:32 实锤：残留的 quiet 让解锁后判定永久挂起、保护假死 4 小时。
  // 真重叠（锁屏横跨静默时段）走上面的 state.suspended 分支，不受影响。
  if (suspendSources.size) suspendSources.clear();
  suspendSources.add(by);
  lockProbeBase = null; lockProbeRun = 0; // v1.0.2：新挂起重置看门狗基线
  state.suspended = true;
  state.suspendedBy = by;
  state.suspendText = text;
  gazeScore = 0;

  lastStrangerAt = 0;
  absenceSince = 0; // 挂起时没有帧会来，清零不能依赖"收到帧再清"——否则解锁瞬间带着旧计时立刻二次锁屏（04:28:36 实锤）
  hideShield();
  log(`判定挂起（${by}）：摄像头已让出`);
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('control', { on: false, threshold: settings.threshold });
  sendState();
}
function resumeDetection(by) {
  suspendSources.delete(by); // v1.9.6：先摘自己的来源——挂起已被其他路径解除（开关/临时接管）时也不能留脏账
  if (!state.suspended) return;
  if (suspendSources.size) {
    state.suspendedBy = [...suspendSources][0]; // 还有别的来源挂着（锁屏横跨静默时段）
    log('挂起来源还剩：' + [...suspendSources].join(','));
    sendState();
    return;
  }
  state.suspended = false;
  state.suspendedBy = '';
  state.suspendText = '';
  gazeScore = 0;
  camGraceUntil = Date.now() + 8000; // 摄像头刚让出去过，回来给它宽限期
  log(`判定恢复（${by}）`);
  // v1.9.5：恢复的 control-on 延迟 1.5 秒再发——解锁瞬间 Windows Hello 还握着摄像头，
  // 立即 start() 必撞 "Device in use"（08:49:08 实锤：每次解锁后 UI 闪"检测不可用"1~2 秒）。
  // 与渲染进程 'detector:reconnect' 的 1.5 秒延迟同口径；宽限窗内又锁屏/停止保护则不发。
  const sendControlOn = () => {
    if (state.suspended || !state.running) return; // 宽限窗内又锁屏/手动停止 → 不拉摄像头
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('control', { on: true, threshold: settings.threshold });
  };
  if (state.running) setTimeout(sendControlOn, 1500); else sendControlOn();
  // 挂起期间武装的崩溃自动恢复：等挂起真正解除后再拉起保护（深审🔴1 的另一半）
  if (pendingRearm) { pendingRearm = false; log('挂起解除，执行渲染进程崩溃后的自动恢复'); setRunning(true); }
  tickQuiet(); // 恢复后重估定时关闭时段：锁屏横跨静默时段时，解锁不能把静默中的摄像头拉起
  sendState();
}
// 定时关闭时段（支持跨午夜，如 22:00→07:00；start===end 视为未配置）
function inQuietRange(now = new Date()) {
  if (!settings.quiet || !settings.quiet.on) return false;
  const toMin = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };
  const a = toMin(settings.quiet.start), b = toMin(settings.quiet.end);
  if (a === b) return false;
  const t = now.getHours() * 60 + now.getMinutes();
  return a < b ? (t >= a && t < b) : (t >= a || t < b);
}
let quietWasActive = false; // 边沿触发：进时段挂起一次、出时段恢复一次（时段内手动开启保护视为临时接管）
function tickQuiet() {
  const active = inQuietRange();
  if (active === quietWasActive) return;
  quietWasActive = active;
  if (active) suspendDetection('quiet', `定时关闭中（${settings.quiet.start}–${settings.quiet.end}）`);
  else resumeDetection('quiet');
}

// ---------- 判定核心 ----------
// 离开自动锁屏：座位上连续 absenceMinutes 没有脸 → 调系统锁屏。
// 语义抄屏风（absenceLock / absenceLockMin）：只在"看不到人"时计时，看到脸立刻清零；
// 挂起/停保护时不计时；SELFTEST 只记日志不动真机。
// 返回 true = 本次触发了锁屏（供自检断言）。
// v1.0.1：锁屏挂起看门狗 —— 2026-12-20 实锤：突然锁屏后再解锁，Electron 的 unlock-screen 事件没来，
// state.suspended 卡在 lock 上，摄像头停着保护死掉十几分钟。挂起期间每 8 秒用 OpenInputDesktop 看
// 当前输入桌面是不是 Winlogon：若是 Default（已解锁）→ 主动 resumeDetection。
let lastLockProbeAt = 0;
let lockProbeBusy = false;
let pendingAutoStart = false; // 启动时系统处于锁屏（--autostart 启动场景）：等解锁后再开保护
let lastPendingProbeAt = 0;
let lockProbeBase = null; // 挂起后首个 WTS flags 采样（锁定基线）；null=未采样
let lockProbeRun = 0;     // 偏离基线的连续采样数
const DESK_PROBE_PS = [
  "$ProgressPreference = 'SilentlyContinue'",
  'Add-Type @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public class APLockQ {',
  '  [DllImport("wtsapi32.dll")] public static extern bool WTSQuerySessionInformation(IntPtr hServer, int sessionId, int infoClass, out IntPtr ppBuffer, out int pBytes);',
  '  [DllImport("wtsapi32.dll")] public static extern void WTSFreeMemory(IntPtr p);',
  '  public static int Flags() { IntPtr buf; int bytes; if (!WTSQuerySessionInformation(IntPtr.Zero, -1, 25, out buf, out bytes)) return -1; int f = Marshal.ReadInt32(buf, 16); WTSFreeMemory(buf); return f; }',
  '}',
  '"@',
  '[APLockQ]::Flags()',
].join('\n');
const DESK_PROBE_ENC = Buffer.from(DESK_PROBE_PS, 'utf16le').toString('base64');
// v1.0.2：读 WTS SessionFlags（offset 16：0=LOCK 1=UNLOCK）回调
function probeWtsFlags(cb) {
  exec('powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + DESK_PROBE_ENC, { timeout: 8000 }, (err, stdout) => {
    if (err) return cb(-1);
    const f = parseInt((String(stdout || '').trim().split(String.fromCharCode(10)).pop() || '').trim(), 10);
    cb(Number.isFinite(f) ? f : -1);
  });
}
function tickPendingAutoStart() {
  if (!pendingAutoStart) return;
  if (Date.now() - lastPendingProbeAt < 5000) return;
  lastPendingProbeAt = Date.now();
  probeWtsFlags((f) => {
    if (pendingAutoStart && f === 1) { pendingAutoStart = false; log('已解锁 → 自动开启保护'); setRunning(true); }
  });
}
function tickLockWatchdog() {
  if (!(state.suspended && state.suspendedBy === 'lock')) return;
  if (lockProbeBusy || Date.now() - lastLockProbeAt < 8000) return;
  lastLockProbeAt = Date.now();
  lockProbeBusy = true;
  exec('powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + DESK_PROBE_ENC, { timeout: 8000 }, (err, stdout) => {
    lockProbeBusy = false;
    if (err) return;
    const lastLine = (String(stdout || '').trim().split(String.fromCharCode(10)).pop() || '').trim();
    const flags = parseInt((String(stdout || '').trim().split(String.fromCharCode(10)).pop() || '').trim(), 10);
    if (!(flags >= 0)) return; // 探测失败 → 保持挂起
    // WTSINFOEXW Level1.SessionFlags（结构里在 offset 16；offset 12 是 SessionState 恒 0——
    // 之前读错了偏移导致看门狗永远认为还锁着，锁屏解锁事件丢失后就一直挂着）。
    // 语义：WTS_SESSIONSTATE_LOCK=0 / WTS_SESSIONSTATE_UNLOCK=1。
    if (flags !== 1) { lockProbeRun = 0; return; } // 仍处于锁定状态
    lockProbeRun += 1;
    if (lockProbeRun < 2) return; // 连续 2 次（8s 间隔）确认解锁再恢复，防抖动
    lockProbeRun = 0;
    if (state.suspended && state.suspendedBy === 'lock') {
      log('[watchdog] 桌面已解锁但没收到 unlock 事件 → 自动恢复判定');
      resumeDetection('lock');
      if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('detector:reconnect');
    }
  });
}

function tickLeaveLock(absent, now, ignoreIdleGate) {
  if (!settings.leaveLock.on || lockInFlight) { absenceSince = 0; return false; }
  if (!absent) { absenceSince = 0; return false; }
  // 键鼠活跃门（v1.5.2）：刚有键鼠输入 = 人就坐在电脑前（可能只是低头/侧身让摄像头看不见），
  // 绝不能因为"画面里没脸"就把人锁出去——这是 2026-12-11 "一直在电脑旁还是锁屏了"的主因之一。
  // 只有「座位上没脸」并且「键鼠静止超过 3 秒」才继续累计离座时长。
  let idleSec = 0;
  try { idleSec = powerMonitor.getSystemIdleTime(); } catch {}
  if (!ignoreIdleGate && Number.isFinite(idleSec) && idleSec < 3) { absenceSince = 0; return false; }
  if (!absenceSince) {
    absenceSince = now;
    log(`[leavelock] 座位上没有脸且键鼠静止，开始计时 ${settings.leaveLock.minutes} 分钟`);
    return false;
  }
  const limitMs = settings.leaveLock.minutes * 60000;
  if (now - absenceSince < limitMs) return false;
  lockInFlight = true;
  absenceSince = 0;
  const why = `座位上持续 ${settings.leaveLock.minutes} 分钟没有脸且键鼠无操作`;
  log('[leavelock] ' + why + ' → 先让出摄像头再锁屏' + (SELFTEST ? '（自检模式：不真锁）' : ''));
  if (SELFTEST) { lockInFlight = false; return true; }
  // v1.0.2：先让出摄像头再锁屏。Windows Hello 人脸解锁在锁屏界面要抢摄像头——
  // 持着摄像头的瞬间执行 LockWorkStation，Hello 初始化必撞"摄像头被占用"
  // （用户实锤）。先挂起让渲染端 stop()，等 camera stopped 确认（1.5 秒兜底）再真正锁屏。
  const stopMark = lastCameraStoppedAt;
  suspendDetection('lock', '离开锁屏中 · 摄像头已让出');
  const lockStart = Date.now();
  const lockPoll = setInterval(() => {
    if (!lockInFlight) { clearInterval(lockPoll); return; } // 期间保护被关
    if (state.suspended !== true || state.suspendedBy !== 'lock') { clearInterval(lockPoll); lockInFlight = false; log('[leavelock] 等待期间已解锁/解除挂起 → 取消锁屏'); return; }
    const confirmed = lastCameraStoppedAt !== stopMark;
    const waited = Date.now() - lockStart;
    if (confirmed || waited >= 1500) {
      clearInterval(lockPoll);
      exec('rundll32.exe user32.dll,LockWorkStation', { timeout: 5000 }, (err) => {
        lockInFlight = false;
        if (err) log('[leavelock] 锁屏失败: ' + err.message);
        else log('[leavelock] 已锁屏（摄像头已先让出）');
      });
    }
  }, 100);
  return true;
}

function onDetect(p) {
  if (!p || !p.ok) return; // 本帧无信息，断流交给看门狗
  if (state.detectorDead) { state.detectorDead = false; sendState(); }
  const now = Date.now();
  lastFrameAt = now;
  state.faceCount = p.strangers;
  state.faceTotal = typeof p.faces === 'number' ? p.faces : 0;
  if (!state.running || state.suspended) {
    gazeScore = 0;
    absenceSince = 0; // 挂起/停保护期间不计离开时长
    strangerSince = 0;
    if (lastSnowLevel !== 0) { lastSnowLevel = 0; broadcastShields('shield-intensity', 0); }
    if (state.shieldVisible && state.lastReason !== 'preview') hideShield(); // 预览不被安全帧收走
    return;
  }
  // 离开自动锁屏（屏风 absenceLock 同款）：只认「座位上没有脸」的时长。
  // presence 由检测端给（false = 座位上确认没有脸）；缺省/其它值一律不算离开——宁可不锁也不误锁。
  tickLeaveLock(p.presence === false, now);

  // 唯一触发：画面里出现"我之外的人"→ 遮屏。
  // 计分制：有陌生人帧 +2（上限 6）、安全帧 -0.5，≥3 触发。
  // 同时记下"最后一次见到陌生人"的时间——遮罩是否解除看它，而不是看单帧。
  if (p.strangers >= 1) {
    gazeScore = Math.min(6, gazeScore + 2);
    lastStrangerAt = now;

    if (gazeScore >= 3 && (!state.shieldVisible || state.lastReason !== 'peeper')) {
      log(`[trigger] faces=${p.faces} strangers=${p.strangers}`);
      showShield('peeper');
    }
    // v1.0.3：雪势三档随注视时长增强（可关）；只在档位变化时推给遮罩窗
    if (!strangerSince) strangerSince = now;
    const level = !settings.snowIntensify || !state.shieldVisible ? 0
      : now - strangerSince >= 15000 ? 2 : now - strangerSince >= 5000 ? 1 : 0;
    if (level !== lastSnowLevel) { lastSnowLevel = level; broadcastShields('shield-intensity', level); }
    // v1.0.4：持续注视（档位 2）时每 15 秒再触发一次雪帘提醒，防止"盯着不放"被习惯化
    if (settings.snowBurst && level === 2 && now - lastBurstAt >= 15000) { lastBurstAt = now; broadcastShields('shield-burst'); }
    return;
  }
  // 陌生人离开：恢复时长过后清注视计时与雪势档位
  if (strangerSince && now - (lastStrangerAt || 0) >= settings.restoreSec * 1000) {
    strangerSince = 0;
    if (lastSnowLevel !== 0) { lastSnowLevel = 0; broadcastShields('shield-intensity', 0); }
  }
  gazeScore = Math.max(0, gazeScore - 0.5);

  // 恢复：距"最后一次见到陌生人"超过保留时长（恢复滑条，默认 3 秒）才解除。
  // 检测端轨迹保留窗口（3 秒）的作用是身份连续——陌生人重现后 1 帧内 strangers 回 1，
  // 不必重攒计分；它不保持 strangers=1（漏检第一帧即归 0）。所以实际闪烁容差
  // ≈ 本保留时长一档（0.5~3 秒），不是 6 秒——调参时按这个模型算（终审🟡3 改实）。
  if (state.shieldVisible) {
    const sinceStranger = now - (lastStrangerAt || 0);
    // 预览（reason=preview）不受恢复延迟控制——它是用户主动打开的效果展示，只随用户停止/挂起而收
    if (sinceStranger >= settings.restoreSec * 1000 && state.lastReason !== 'preview') hideShield();
  }
}
setInterval(() => {
  tickQuiet(); // 定时关闭时段边沿检测：进时段挂起让出摄像头，出时段恢复
  tickLockWatchdog(); // v1.0.1：锁屏挂起后解锁事件丢失的自愈看门狗
  tickPendingAutoStart(); // v1.0.2：启动时锁屏中（--autostart）→ 等解锁自动开保护
  // 摄像头断流看门狗（含冷启动从未出帧）。解锁/唤醒后的宽限期内摄像头被系统短暂切断属正常，不误报
  if (state.running && !state.suspended && Date.now() >= camGraceUntil) {
    const ref = lastFrameAt > 0 ? lastFrameAt : startedAt;
    if (Date.now() - ref > CAMERA_STALE_MS) {
      absenceSince = 0; // 断流=观测失效：断流期间不计离座时长，恢复首帧也不能拿旧计时直接误锁
      if (settings.cameraFailProtect) {
        // 显式预览期间不顶掉：预览是用户主动的效果展示（检测不可用在主窗口药丸仍可见）；
        // 预览收起后 shieldVisible=false，下一个周期照常 fail-closed 亮灯
        if (!state.shieldVisible || (state.lastReason !== 'camera' && state.lastReason !== 'preview')) showShield('camera');
      }
    }
  }
}, 500);

// ---------- IPC ----------
ipcMain.on('detect', (_e, payload) => onDetect(payload));
let detectorModelLoaded = false;
ipcMain.on('detect-log', (_e, msg) => {
  log('[detector] ' + msg);
  const was = state.detectorDead;
  // 引擎就绪握手（v1.5.2）：改用宽松正则 —— 这个坑踩了第二次（2026-11-30 是
  // 'model loaded' vs 'face model loaded'，这次是把串改成了 'face models ready (...)'，
  // 主进程还在找 /face model loaded/ 于是永远不命中 → 崩溃后不自动恢复 + 自检 STEP4 假绿）。
  // 以后 detector 侧改文案也不会再断：只要同时含 face/model + loaded/ready 就算就绪。
  if (/face models?[\s\S]*\b(loaded|ready)\b/i.test(msg)) {
    detectorModelLoaded = true;
    state.detectorDead = false;
    // 🔴挂起态守卫：锁屏/静默时段中渲染进程崩溃 → 自动恢复必须等挂起解除，
    // 否则会把摄像头从 Hello 手里抢回来、静默时段出现"摄像头开着判定关着"的空窗（深审🔴1）
    if (pendingRearm && !state.suspended) { pendingRearm = false; log('渲染进程已恢复，重新开启保护'); setRunning(true); }
  }
  if (msg === 'camera ok') state.detectorDead = false;
  if (msg === 'camera stopped') lastCameraStoppedAt = Date.now(); // v1.0.2：离开锁屏等这个确认再 LockWorkStation
  if (/^(fatal:|start fail:|loop fail:|track ended)/.test(msg)) state.detectorDead = true;
  if (state.detectorDead !== was) sendState();
});
ipcMain.on('win:minimize', () => { if (mainWin && !mainWin.isDestroyed()) mainWin.minimize(); });
// v1.0.2：最大化/还原（窗口 resizable:false，setBounds 手工切工作区/还原原 bounds）
let preMaxBounds = null; // null=未最大化；非空=最大化前 bounds
ipcMain.on('win:maximize', () => {
  if (!mainWin || mainWin.isDestroyed()) return;
  try {
    if (preMaxBounds) { mainWin.setBounds(preMaxBounds); preMaxBounds = null; }
    else {
      const cur = mainWin.getBounds();
      const d = screen.getDisplayMatching(cur);
      preMaxBounds = cur;
      mainWin.setBounds(d.workArea);
    }
    mainWin.webContents.send('win:maxstate', !!preMaxBounds);
  } catch (e) { log('win:maximize fail: ' + (e && e.message)); }
});
ipcMain.on('control:start', () => setRunning(true));
ipcMain.on('control:stop', () => setRunning(false));
// 跑马灯预览（v1.7.0 用户令：预览要存在，无 3 秒限制）：toggle——开=一直显示，关=收起
let marqueePreviewOn = false;
ipcMain.on('control:preview', () => {
  log('[preview] toggle, 当前=' + marqueePreviewOn);
  if (!marqueePreviewOn) {
    marqueePreviewOn = true;
    showShield('preview');
  } else {
    marqueePreviewOn = false;
    if (state.shieldVisible && state.lastReason === 'preview') hideShield(); // 只收预览
  }
  sendState();
});

ipcMain.on('control:refreshweather', () => { refreshSnowTheme(true).catch(() => {}); }); // 续修10：跳过当日缓存强制重查
// 摄像头真实分辨率上报：把窗口定成 1:1 物理像素（画质不被窗口缩放破坏），放不下一屏则等比缩
ipcMain.on('cam:info', (_e, info) => {
  if (!info || !mainWin || mainWin.isDestroyed()) return;
  const { width, height } = info;
  if (!(width > 0 && height > 0)) return;
  try {
    const disp = screen.getDisplayMatching(mainWin.getBounds());
    const sf = disp.scaleFactor || 1;
    const wa = disp.workArea;
    const availW = Math.floor(wa.width - 60), availH = Math.floor(wa.height - 40);
    // CSS 像素 = 物理像素 / DPI 缩放：正好让窗口物理像素 = 源分辨率（1:1，零缩放）
    let cssW = width / sf, cssH = height / sf;
    const k = Math.min(1, availW / cssW, availH / cssH); // 一屏放不下就等比缩
    cssW = Math.floor(cssW * k); cssH = Math.floor(cssH * k);
    const [curW, curH] = mainWin.getContentSize();
    if (Math.abs(curW - cssW) > 4 || Math.abs(curH - cssH) > 4) {
      mainWin.setContentSize(cssW, cssH);
      const x = Math.floor(wa.x + (wa.width - cssW) / 2), y = Math.floor(wa.y + (wa.height - cssH) / 2);
      mainWin.setPosition(x, y);
      log(`窗口按摄像头 ${width}x${height}（DPI ${sf}）定形 ${cssW}x${cssH} css px`);
    }
  } catch (e) { log('cam:info 定形失败: ' + (e && e.message)); }
});
ipcMain.handle('settings:get', () => settings);
// ---------- 检查更新（v1.9.7）：唯一联网行为，settings.updateCheck 可关 ----------
// 双源：AtomGit 优先（国内可达），GitHub 兜底；/releases/latest 返回最新正式版。
const UPDATE_SOURCES = [
  // 国内优先：AtomGit 发布页与附件下载都在国内 CDN（v1.9.8 用户令：下载走国内快速通道）
  { api: 'https://api.atomgit.com/api/v5/repos/lycheexs/antipeek/releases/latest',
    page: (t) => 'https://atomgit.com/lycheexs/antipeek/releases/tag/' + t,
    download: (t) => 'https://atomgit.com/lycheexs/antipeek/releases/download/' + t + '/AntiPeek-' + t + '-Win64.exe' },
  // GitHub 兜底：下载走 gh-proxy 国内加速通道（直连 github.com 很慢/易超时）
  { api: 'https://api.github.com/repos/lycheezw/antipeek/releases/latest',
    page: (t) => 'https://github.com/lycheezw/antipeek/releases/tag/' + t,
    download: (t) => 'https://gh-proxy.com/https://github.com/lycheezw/antipeek/releases/download/' + t + '/AntiPeek-' + t + '-Win64.exe' },
];
function isNewerVersion(latest, current) {
  const a = String(latest).split('.').map(Number), b = String(current).split('.').map(Number);
  if (a.length !== 3 || b.length !== 3 || a.some(Number.isNaN) || b.some(Number.isNaN)) return false;
  return a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));
}
async function checkForUpdates(manual) {
  if (!manual && !settings.updateCheck) return; // 关掉检查更新：自动检查静默跳过，手动仍可用
  const current = app.getVersion();
  if (manual) { updateChecking = true; sendState(); } // v1.0.5：手动检查中状态同步给 UI
  try {
    for (const src of UPDATE_SOURCES) {
      try {
        const res = await fetch(src.api, { headers: { 'User-Agent': 'antipeek-update-check' }, signal: AbortSignal.timeout(8000) });
        if (!res.ok) continue;
        const j = await res.json();
        const tag = String(j.tag_name || '').trim();
        if (!/^v?\d+\.\d+\.\d+$/.test(tag)) continue;
        const clean = tag.replace(/^v/, '');
        const available = isNewerVersion(clean, current);
        const notes = available ? String(j.body || '').split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#') && !/^\*?\*?下载/.test(s)).slice(0, 6).join('\n') : '';
        state.update = { available, latest: clean, current, notes, url: src.page(tag), download: available ? src.download(tag) : '', failed: false, manual: !!manual };
        log('[update] ' + (available ? '新版本 ' + clean + ' 可用（当前 ' + current + '）' : '已是最新 ' + current));
        sendState();
        return;
      } catch (e) { /* 本源失败（离线/被墙）：换下一个源 */ }
    }
    if (manual) { state.update = { available: false, latest: '', current, notes: '', url: '', download: '', failed: true, manual: true }; sendState(); log('[update] 检查失败（离线或发布平台不可达）'); }
  } finally {
    if (manual) { updateChecking = false; sendState(); }
  }
}
ipcMain.on('control:checkupdate', () => { checkForUpdates(true).catch(() => {}); });
ipcMain.on('control:openurl', (_e, url) => { if (/^https:\/\/(atomgit\.com|github\.com|gh-proxy\.com|ghproxy\.net)\//.test(String(url))) shell.openExternal(String(url)); });

ipcMain.handle('settings:update', (_e, patch) => {
  if (Number.isFinite(patch.threshold)) settings.threshold = Math.min(0.6, Math.max(0.25, patch.threshold));
  if (Number.isFinite(patch.restoreSec)) settings.restoreSec = Math.min(3, Math.max(0.5, patch.restoreSec));
  if (typeof patch.cameraFailProtect === 'boolean') settings.cameraFailProtect = patch.cameraFailProtect;
  if (patch.leaveLock && typeof patch.leaveLock === 'object') {
    const lv = settings.leaveLock;
    if (typeof patch.leaveLock.on === 'boolean') lv.on = patch.leaveLock.on;
    const m = Number(patch.leaveLock.minutes);
    if (Number.isFinite(m) && m >= 0.0833 && m <= 60) lv.minutes = m;
    if (!lv.on) absenceSince = 0; // 关掉就清计时
  }
  if (patch.quiet && typeof patch.quiet === 'object') {
    const q = settings.quiet;
    if (typeof patch.quiet.on === 'boolean') q.on = patch.quiet.on;
    for (const k of ['start', 'end']) {
      if (typeof patch.quiet[k] === 'string' && /^\d{2}:\d{2}$/.test(patch.quiet[k])) q[k] = patch.quiet[k];
    }
    tickQuiet(); // 开关/时间改完立即生效：正好在时段内就挂起，正好在时段外就恢复
  }
  if (typeof patch.updateCheck === 'boolean') settings.updateCheck = patch.updateCheck;
  if (typeof patch.alertText === 'string') settings.alertText = patch.alertText.trim().slice(0, 50);
  if (typeof patch.snowBurst === 'boolean') settings.snowBurst = patch.snowBurst;
  if (typeof patch.snowIntensify === 'boolean') settings.snowIntensify = patch.snowIntensify;
  if (typeof patch.cameraPreview === 'boolean') settings.cameraPreview = patch.cameraPreview;
  if (typeof patch.snowTheme === 'string' && SNOW_THEMES.includes(patch.snowTheme)) settings.snowTheme = patch.snowTheme;
  if (typeof patch.weatherCity === 'string') settings.weatherCity = patch.weatherCity.trim().slice(0, 20);
  if (patch.alertText !== undefined || patch.snowBurst !== undefined) broadcastShields('shield-config', { text: settings.alertText, burst: settings.snowBurst });
  if (patch.snowTheme !== undefined || patch.weatherCity !== undefined) refreshSnowTheme().catch(() => {});
  saveSettings();
  // 注意：配置变更不广播 control（那会 stop/start 摄像头流重启检测，带来数秒盲区）；阈值热更靠渲染进程共享的 settings 引用生效
  sendState(); // 提醒设置变更即时同步 UI
  return settings;
});
ipcMain.handle('autostart:get', () => settings.autostart);
ipcMain.handle('autostart:set', (_e, on) => { setAutostart(on); return settings.autostart; });

// ---------- 推理引擎（worker_threads） ----------
// 为什么推理跑在主进程 worker 里：onnxruntime-web 的 wasm 运行时在 Electron 渲染进程
// （含 Web Worker、各 wasm 变体）里一 create session 就 CHECK 崩溃（2026-12-10 实测
// exitCode 0x80000003）；主进程 worker_threads 里稳定 YuNet 33~38ms/帧、活体 10~13ms。
// 帧数据只经 IPC 在内存里过一遍（transfer，零拷贝），不落盘、不出本机。
let engineWorker = null;
let engineReadyPromise = null;
let engineReadyResolve = null;
let engineReadyReject = null;
const enginePending = new Map();
let engineSeq = 0;
const ENGINE_READY_TIMEOUT_MS = 30000; // 模型加载（wasm 编译+两模型）正常 ~1s，30s 是死透的兜底
const ENGINE_CALL_TIMEOUT_MS = 5000;   // 单次推理（YuNet 33~38ms / 活体 10~13ms），5s 远超正常值

// worker 起不来的统一善后：让挂着的 ready Promise 有个结论（否则 invoke('engine:ready') 永挂，
// 渲染进程第一步 await 就卡死 → busy 永 true → 整条检测链停摆，v1.5.2 审出的 🔴）
function failEngine(reason) {
  const r = engineReadyReject;
  engineReadyResolve = null;
  engineReadyReject = null;
  engineReadyPromise = null;
  for (const [, p] of enginePending) p.reject(new Error(reason));
  enginePending.clear();
  if (engineWorker) { try { engineWorker.terminate(); } catch {} engineWorker = null; }
  if (r) { try { r(new Error(reason)); } catch {} }
}

function ensureEngine() {
  if (engineReadyPromise) return engineReadyPromise;
  engineReadyPromise = new Promise((resolve, reject) => { engineReadyResolve = resolve; engineReadyReject = reject; });
  try {
    engineWorker = new Worker(path.join(__dirname, 'engine-worker.js'), { workerData: { root: __dirname } });
  } catch (e) {
    log('[engine] worker 启动失败: ' + e.message);
    failEngine('worker 启动失败: ' + e.message);
    return Promise.reject(e);
  }
  // 加载超时守卫：worker 没崩但卡住（wasm 编译异常等）时也要有个结论
  const readyTimer = setTimeout(() => {
    if (engineReadyPromise) { log('[engine] 模型加载超时（' + ENGINE_READY_TIMEOUT_MS + 'ms），重建 worker'); failEngine('模型加载超时'); }
  }, ENGINE_READY_TIMEOUT_MS);
  if (readyTimer.unref) readyTimer.unref();
  engineWorker.on('message', (msg) => {
    if (!msg) return;
    if (msg.type === 'ready') {
      clearTimeout(readyTimer);
      log('[engine] 模型加载完成（wasm 线程=' + msg.threads + '）');
      const r = engineReadyResolve; engineReadyResolve = null; engineReadyReject = null;
      if (r) { try { r(true); } catch {} }
      return;
    }
    if (msg.type === 'error') {
      clearTimeout(readyTimer);
      log('[engine] 初始化失败: ' + msg.error);
      // 初始化失败也必须重建：原来只 reject，worker 进程还活着 → 后续每次请求立即失败、
      // 永不重建（v1.5.2 审出的 🔴）。terminate 后由 exit 处理器清引用，下次请求重新拉起。
      failEngine('初始化失败: ' + msg.error);
      return;
    }
    const p = enginePending.get(msg.id);
    if (!p) return;
    enginePending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result); else p.reject(new Error(msg.error));
  });
  engineWorker.on('error', (e) => {
    log('[engine] worker 错误: ' + ((e && e.message) || e));
    clearTimeout(readyTimer);
    failEngine('worker 错误: ' + ((e && e.message) || e));
  });
  engineWorker.on('exit', (code) => {
    log('[engine] worker 退出 code=' + code);
    clearTimeout(readyTimer);
    // 关键：exit 时若 ready 还没 settle，必须 reject（原来只清引用，旧 Promise 永久 pending）
    failEngine('engine worker 已退出 code=' + code);
    for (const [, p] of enginePending) p.reject(new Error('engine worker 已退出')); // failEngine 已覆盖，双保险
    enginePending.clear();
  });
  return engineReadyPromise;
}

function engineRequest(type, rgba) {
  return ensureEngine().then(() => new Promise((resolve, reject) => {
    if (!engineWorker) { reject(new Error('engine worker 不在')); return; }
    const id = ++engineSeq;
    // 单次调用超时：worker 卡死时 invoke 不返回 → 渲染进程 busy 永不复位 → 检测停摆且无日志。
    // 超时就判这个请求失败（调用方按"本帧无结果"处理），并重建 worker 自愈。
    const timer = setTimeout(() => {
      if (!enginePending.has(id)) return;
      enginePending.delete(id);
      reject(new Error('engine 调用超时（' + ENGINE_CALL_TIMEOUT_MS + 'ms）'));
      log('[engine] 调用超时，重建 worker');
      failEngine('调用超时');
    }, ENGINE_CALL_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    enginePending.set(id, { resolve, reject, timer });
    // transfer 出去，避免 1.6MB 帧数据再复制一份
    engineWorker.postMessage({ id, type, rgba }, rgba && rgba.buffer ? [rgba.buffer] : undefined);
  }));
}

ipcMain.handle('engine:ready', () => ensureEngine().then(() => true));
ipcMain.handle('engine:yunet', (_e, rgba) => {
  if (!rgba || rgba.byteLength !== 640 * 640 * 4) throw new Error('bad frame size');
  return engineRequest('yunet', rgba);
});
ipcMain.handle('engine:liveness', (_e, rgba) => {
  if (!rgba || rgba.byteLength !== 128 * 128 * 4) throw new Error('bad crop size');
  return engineRequest('liveness', rgba);
});

function sendState() {
  applyTrayLook(); // 悬停文字（新版本提示）随状态同步
  const snap = {
    ...state,
    marqueePreview: marqueePreviewOn, // 渲染进程重载后预览开关不丢（UI 对齐主进程真实状态）
    cameraOk: lastFrameAt > 0 && Date.now() - lastFrameAt <= CAMERA_STALE_MS,
    grace: Date.now() < camGraceUntil, // v1.0.5：解锁/恢复后的摄像头宽限窗（UI 期间不闪"检测不可用"）
    alertText: settings.alertText, snowBurst: settings.snowBurst, snowIntensify: settings.snowIntensify,
    cameraPreview: settings.cameraPreview, snowTheme: settings.snowTheme, weatherCity: settings.weatherCity, snowThemeResolved, weatherDesc, weatherState, weatherErr,
    autostart: settings.autostart,
    updateChecking,
  };
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('state', snap);
}

// ---------- 自检模式 ----------
function selftest() {
  const t0 = Date.now();
  let fail = 0;
  const slog = (m) => log('[selftest] ' + m);
  const chk = (name, cond) => { if (!cond) fail++; slog((cond ? 'PASS ' : 'FAIL ') + name); };
  const step = (ms, fn) => setTimeout(fn, ms - (Date.now() - t0));
  const F = (faces, strangers = 0, gazing = false) => ({ ok: true, faces, strangers, strangerGazing: gazing });
  // STEP6 排期按"保留时长"（恢复滑条，默认 3 秒）算——遮罩依据 lastStrangerAt 保持这么久
  const holdMs = settings.restoreSec * 1000;
  const restoreEnd = 5300 + holdMs + 1200;
  step(1500, () => slog('STEP1 遮罩显示'));
  step(1600, () => showShield('peeper'));
  step(3200, () => chk('STEP2 遮罩可见=1 块屏', Array.from(shields.values()).filter((w) => w.isVisible()).length === 1));
  step(4000, () => hideShield());
  step(4500, () => chk('STEP3 遮罩已隐藏', state.shieldVisible === false));

  // STEP5：判定状态机注入（不需要摄像头）
  step(5000, () => {
    state.running = true;
    startedAt = lastFrameAt = Date.now();
    for (let i = 0; i < 10; i++) onDetect(F(1));
    chk('STEP5a 只有你自己 → 不遮屏', !state.shieldVisible);
    for (let i = 0; i < 3; i++) onDetect({ ok: true, faces: 2, strangers: 1 });
    chk('STEP5b 画面出现陌生人 3 帧 → 遮屏', state.shieldVisible && state.lastReason === 'peeper');
    hideShield();
    gazeScore = 0; // 子项间清零计分
    // c. 恢复：陌生人离开（画面只剩你自己）→ 遮罩解除
    for (let i = 0; i < 12; i++) onDetect({ ok: true, faces: 1, strangers: 0 });
    chk('STEP5c 安全帧期间 → 遮罩保持解除', !state.shieldVisible);
    // d. 单帧杂讯（只 1 帧有人）→ 不遮；累计 3 帧 → 遮
    onDetect({ ok: true, faces: 2, strangers: 1 });
    chk('STEP5d 仅 1 帧有人（杂讯）→ 不遮屏', !state.shieldVisible);
    for (let i = 0; i < 2; i++) onDetect({ ok: true, faces: 2, strangers: 1 });
    chk('STEP5d 累计 3 帧 → 遮屏', state.shieldVisible);
    hideShield();
  });
  // STEP6：恢复延迟按真实时长——先清掉 STEP5 残留的计分，并把 lastStrangerAt 钉到当前时刻
  //（钉 0 会让第一条安全帧就满足 sinceStranger≥hold，恢复逻辑整段被跳过=假绿，终审🟡4）
  step(5200, () => { hideShield(); gazeScore = 0; lastStrangerAt = Date.now(); showShield('peeper'); });
  for (let t = 5300; t <= restoreEnd; t += 200) step(t, () => onDetect(F(1)));
  step(restoreEnd + 300, () => {
    chk(`STEP6 恢复延迟 ${holdMs / 1000} 秒生效（安全帧喂满后遮罩解除）`, state.shieldVisible === false);
    // STEP7 离开自动锁屏：用显式时间戳直调（不等真实 5 分钟，避免假绿）；
    // SELFTEST 模式下 tickLeaveLock 只记日志不真锁——不会把跑自检的人锁在门外。
    const savedLeave = { ...settings.leaveLock };
    settings.leaveLock = { on: true, minutes: 0.0833 }; // 5 秒档
    absenceSince = 0; lockInFlight = false;
    const tl = Date.now();
    const a = tickLeaveLock(true, tl, true);           // 起步计时
    const b = tickLeaveLock(true, tl + 3000, true);    // 未到点
    const c = tickLeaveLock(true, tl + 5000, true);    // 到点 → 触发
    const d = tickLeaveLock(false, tl + 6000, true);   // 有人 → 清零不触发
    const e2 = tickLeaveLock(true, tl + 7000, true);   // 重新起步
    chk('STEP7 离开锁屏：起步/未到点/到点/有人清零 四态正确', a === false && b === false && c === true && d === false && e2 === false,
      `a=${a} b=${b} c=${c} d=${d} e=${e2}`);
    settings.leaveLock = savedLeave;
    absenceSince = 0; lockInFlight = false;
    state.running = false;
    slog(fail === 0 ? 'SELFTEST PASS' : `SELFTEST FAIL（${fail} 项）`);
    // 退出要晚于 STEP4 的判定窗口（doneAt=restoreEnd+800）：否则 STEP4 行永远来不及打印
    setTimeout(() => app.exit(fail === 0 ? 0 : 1), 900);
  });
  // STEP4：轮询等模型加载完成；必须等 STEP1-6 演完，否则模型热缓存时会抢先退出
  const doneAt = Math.max(8500, restoreEnd + 800);
  const t4 = setInterval(() => {
    if (Date.now() - t0 > 30000) { slog('STEP4 模型加载 FAIL(超时)'); clearInterval(t4); app.exit(2); }
    if (!detectorModelLoaded || Date.now() - t0 < doneAt) return;
    clearInterval(t4);
    chk('STEP4 模型加载', true);
  }, 500);
}

// ---------- 启动 ----------
// 自检模式用独立 userData：不与正式实例抢单例锁、日志、设置——
// 否则正式实例在跑时自检要么拿不到锁直接退出（退出码 0 的假绿），要么断言行被正式实例的日志流覆盖
if (SELFTEST) {
  const ut = path.join(app.getPath('userData'), 'selftest-ut');
  try { fs.rmSync(ut, { recursive: true, force: true }); } catch {}
  app.setPath('userData', ut);
}
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => { if (argv && argv.includes('--replace')) { log('收到 --replace：旧实例优雅退出（部署替换）'); quitAll(); return; } showMainWindow(); });
  app.whenReady().then(() => {
    // 摄像头权限兜底：本地 file:// 页面直接放行 media
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(permission === 'media');
    });
    startNewLog();
    loadSettings();
    if (settings.autostart) setAutostart(true); // 路径自愈：exe 换目录后开机自启注册跟随新路径（portable→固定路径 v1.8.9）
    state.running = false; // 初始 false；1.5 秒后默认自动开启保护（续修11：与保护界面是否打开无关）
    ensureEngine().catch(() => {}); // 预载模型（worker 里 ~1 秒），首次检测零等待
    // Electron 的事件名是 unlock-screen（不是 unlock-workstation）
    powerMonitor.on('unlock-screen', () => onSessionBack('unlock-screen'));
    powerMonitor.on('resume', () => onSessionBack('resume'));
    // 锁屏瞬间把摄像头让出去：Windows Hello 人脸解锁要抢摄像头，我们占着它解锁就会失败
    powerMonitor.on('lock-screen', () => suspendDetection('lock', '系统锁屏中 · 摄像头已让出'));
    createMainWindow();
    createTray();
    screen.on('display-added', ensureShields);
    screen.on('display-removed', ensureShields);
    screen.on('display-metrics-changed', rebuildShields);
    setTimeout(() => checkForUpdates(false).catch(() => {}), 30000); // 启动 30 秒后首查（避开模型加载/摄像头启动高峰）
    setTimeout(() => refreshSnowTheme().catch(() => {}), 2500); // 启动后查今日天气定雪色（仅按天气主题 + 填了城市时联网）
    setInterval(() => { if (settings.snowTheme === 'auto' && settings.weatherCity) refreshSnowTheme().catch(() => {}); }, 30 * 60 * 1000); // 每 30 分钟复查（当天已缓存则跳过）
    setInterval(() => checkForUpdates(false).catch(() => {}), 6 * 60 * 60 * 1000); // 之后每 6 小时复查
    if (SELFTEST) selftest();
    else if (SHIELD_UP) {
      setTimeout(() => showShield('peeper'), 1200);
      setTimeout(() => hideShield(), 120000); // 看样式用（2 分钟后自动收起，避免一直挡屏）——与行 9 注释一致
    }
    else if (!NO_AUTO_PROTECT) setTimeout(() => {
      // 续修11：启动默认开启保护（与保护界面是否打开无关）；锁屏中启动则等解锁后再开
      probeWtsFlags((f) => {
        if (f === 1) { setRunning(true); }
        else if (f === 0) { pendingAutoStart = true; log('启动时系统处于锁屏 → 等解锁后再自动开启保护'); }
        else log('启动自动开保护：WTS 状态探测失败 → 未自动开启');
      });
    }, 1500);
  });
  app.on('window-all-closed', () => { /* 托盘常驻，不随窗口退出 */ });
}
