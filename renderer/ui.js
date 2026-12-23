// 防窥卫士 — 主界面交互（全屏预览 + 书页式设置面板）
const { ipcRenderer } = require('electron');
const video = document.getElementById('cam');
const camOff = document.getElementById('cam-off');
const camOffText = document.getElementById('cam-off-text');
const statusPill = document.getElementById('status-pill');
const btnToggle = document.getElementById('btn-toggle');
const metaCam = document.getElementById('meta-cam');
const metaFaces = document.getElementById('meta-faces');
const segThreshold = document.getElementById('seg-threshold');
const restoreSlider = document.getElementById('restore');
const restoreVal = document.getElementById('restore-val');
const restoreDefaultBtn = document.getElementById('restore-default');
const swCamfail = document.getElementById('sw-camfail');
const swAutostart = document.getElementById('sw-autostart');
const swUpdatecheck = document.getElementById('sw-updatecheck');
const inpAlertText = document.getElementById('inp-alert-text');
const swSnowBurst = document.getElementById('sw-snow-burst');
const swSnowIntensify = document.getElementById('sw-snow-intensify');
const btnCamPreview = document.getElementById('btn-cam-preview');
const segTheme = document.getElementById('seg-theme');
const inpWeatherCity = document.getElementById('inp-weather-city');
const themeHint = document.getElementById('theme-hint');
const weatherStatus = document.getElementById('weather-status');
const btnWeatherRefresh = document.getElementById('btn-weather-refresh');
const protectSub = document.getElementById('protect-sub');
const updateBanner = document.getElementById('update-banner');
const updateHead = document.getElementById('update-head');
const updateNotes = document.getElementById('update-notes');
const btnCheck = document.getElementById('btn-checkupdate');
const btnGodownload = document.getElementById('btn-godownload');
const swQuiet = document.getElementById('sw-quiet');
const quietStart = document.getElementById('quiet-start');
const quietEnd = document.getElementById('quiet-end');
const swLeaveLock = document.getElementById('sw-leavelock');
const leaveLockMin = document.getElementById('leavelock-min'); // 自绘弹出按钮（非原生 select）
const leaveLockPopup = document.getElementById('leavelock-min-popup');
const leaveLockMenu = leaveLockPopup.querySelector('.popup-menu');
const leaveLockLabel = leaveLockMin.querySelector('.popup-label');
const LEAVE_OPTIONS = Array.from(leaveLockMenu.querySelectorAll('[role="option"]'));
const settingsPanel = document.getElementById('settings-panel');
const btnSettings = document.getElementById('btn-settings');

const DEFAULT_RESTORE_SEC = 3;
const THRESHOLD_HINTS = {
  0.6: '稳健：只认清晰正脸，暗光/侧脸易漏检',
  0.45: '标准：平衡档，正常光线下都能认出',
  0.3: '极灵敏：暗光/侧脸/口罩也易认出，偶有误遮',
};
let settings = { threshold: 0.45, restoreSec: 3, cameraFailProtect: true, autostart: false, quiet: { on: false, start: '22:00', end: '07:00' }, leaveLock: { on: true, minutes: 5 } };
let camActive = false;

function updateThresholdHint(v) {
  document.getElementById('threshold-hint').textContent = THRESHOLD_HINTS[v] || THRESHOLD_HINTS[0.45];
}
function applyRestore(sec, persist) {
  restoreSlider.value = Math.round(sec * 10);
  restoreVal.textContent = sec.toFixed(1) + ' 秒';
  settings.restoreSec = sec;
  if (persist) ipcRenderer.invoke('settings:update', { restoreSec: sec });
}

const THEME_NAMES = { white: '冰雪白', gold: '晨光金', pink: '樱粉', blue: '雨夜蓝' };
function updateThemeHint(s) {
  const mode = (s && s.snowTheme) || 'auto';
  if (themeHint) themeHint.textContent = mode !== 'auto'
    ? '已固定：' + (THEME_NAMES[mode] || mode)
    : '按天气自动换色：晴金 · 阴粉 · 雨蓝 · 雪白';
  if (!weatherStatus) return;
  const city = String((s && s.weatherCity) || '').trim();
  let state = 'idle', text = '';
  if (mode !== 'auto') text = '主题已固定，不查天气';
  else if (!city) text = '填城市后自动获取今日天气';
  else if (s && s.weatherState === 'loading') { state = 'loading'; text = '正在获取 ' + city + ' 天气…'; }
  else if (s && s.weatherState === 'error') { state = 'error'; text = '✕ 获取失败：' + ((s && s.weatherErr) || '网络不可达') + ' · 点「刷新」重试'; }
  else if (s && s.weatherDesc) { state = 'ok'; text = '✓ 已获取：' + city + ' ' + s.weatherDesc + ' → ' + (THEME_NAMES[s.snowThemeResolved] || s.snowThemeResolved) + '雪'; }
  else text = '等待获取 ' + city + ' 天气…';
  weatherStatus.dataset.state = state;
  weatherStatus.textContent = text;
}

async function init() {
  settingsPanel.classList.add('open'); // v1.0.2 续修6：默认视图=设置界面（双视图重构后启动两视图都隐藏=黑屏根因）
  settings = { ...settings, ...(await ipcRenderer.invoke('settings:get')) };
  window.__settings = settings; // detector.js 读阈值用
  applyRestore(settings.restoreSec, false);
  swCamfail.checked = settings.cameraFailProtect;
  swQuiet.checked = !!(settings.quiet && settings.quiet.on);
  quietStart.value = (settings.quiet && settings.quiet.start) || '22:00';
  quietEnd.value = (settings.quiet && settings.quiet.end) || '07:00';
  const ll = settings.leaveLock || { on: true, minutes: 5 };
  swLeaveLock.checked = !!ll.on;
  setLeaveLabel(ll.minutes);
  leaveLockMin.disabled = !ll.on; // 关掉时灰色不可点，和开关状态一致
  swAutostart.checked = await ipcRenderer.invoke('autostart:get');
  updateCamPreviewBtn();
  applyCamVisibility();
  for (const b of segTheme.children) b.classList.toggle('active', b.dataset.v === (settings.snowTheme || 'auto'));
  inpWeatherCity.value = settings.weatherCity || '';
  updateThemeHint(settings);
  for (const b of segThreshold.children) b.classList.toggle('active', parseFloat(b.dataset.v) === settings.threshold);
  updateThresholdHint(settings.threshold);
  // v1.0.2 续修：启动不再默认开设置面板（--autostart 场景直接停在保护界面；需要改设置点「设置」）
}

// ---------- 事件 ----------
btnToggle.addEventListener('click', () => {
  const wasRunning = settings.running;
  ipcRenderer.send(wasRunning ? 'control:stop' : 'control:start');
  setView(wasRunning ? 'settings' : 'cam'); // 停止→设置页；开启→摄像头页
});
document.getElementById('btn-close').addEventListener('click', () => window.close());
document.getElementById('btn-min').addEventListener('click', () => ipcRenderer.send('win:minimize')); // 最小化到任务栏（原来和 × 一样直接关窗=假按钮）
const btnMax = document.getElementById('btn-max');
btnMax.addEventListener('click', () => ipcRenderer.send('win:maximize'));
ipcRenderer.on('win:maxstate', (_e, maxed) => { btnMax.textContent = maxed ? '❐' : '□'; btnMax.title = maxed ? '还原窗口' : '最大化'; });
// 书页式设置面板：右上角「设置」翻出，× 收起
// v1.0.2 续修4：双视图切换（settings=默认主界面 / cam=摄像头画面页）
function setView(view) {
  const cam = view === 'cam';
  document.body.classList.toggle('view-cam', cam);
  document.body.classList.toggle('panel-open', !cam); // 续修7：恢复 v1.0.1 × 命中语义——设置页时顶部 HUD 让出命中区
  applyCamVisibility();
}
const togglePanel = (open) => setView(open ? 'settings' : 'cam'); // 兼容旧调用点
btnSettings.addEventListener('click', () => setView('settings')); // 设置按钮=摄像头页回设置页
document.getElementById('btn-open-protect').addEventListener('click', () => setView('cam')); // 续修10：设置页→保护界面入口
ipcRenderer.on('ui:open-settings', () => togglePanel(true));

// 续修10 画面可见性：保护界面 且「显示摄像头画面」开关开 → 显示画面；设置页一律不显示（办公室防直出）
function updateCamPreviewBtn() {
  if (btnCamPreview) btnCamPreview.textContent = settings.cameraPreview ? '隐藏画面' : '显示画面';
}
function applyCamVisibility() {
  const show = document.body.classList.contains('view-cam') && settings.cameraPreview === true;
  document.body.classList.toggle('hide-cam', !show);
}

segThreshold.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  for (const x of segThreshold.children) x.classList.remove('active');
  b.classList.add('active');
  settings.threshold = parseFloat(b.dataset.v);
  updateThresholdHint(settings.threshold);
  ipcRenderer.invoke('settings:update', { threshold: settings.threshold });
});

// 跑马灯预览（toggle 持续式）：点一下一直显示，再点收起（只收预览不收真提醒）
let marqueePreviewOn = false;
document.getElementById('btn-style-preview').addEventListener('click', () => {
  marqueePreviewOn = !marqueePreviewOn;
  document.getElementById('btn-style-preview').textContent = marqueePreviewOn ? '收起预览' : '预览效果';
  ipcRenderer.send('control:preview');
});

restoreSlider.addEventListener('input', () => applyRestore(restoreSlider.value / 10, false));
restoreSlider.addEventListener('change', () => applyRestore(restoreSlider.value / 10, true));
restoreDefaultBtn.addEventListener('click', () => applyRestore(DEFAULT_RESTORE_SEC, true));
swCamfail.addEventListener('change', () => {
  settings.cameraFailProtect = swCamfail.checked;
  ipcRenderer.invoke('settings:update', { cameraFailProtect: settings.cameraFailProtect });
});
swUpdatecheck.addEventListener('change', () => ipcRenderer.invoke('settings:update', { updateCheck: swUpdatecheck.checked }));
let alertTextTimer = null;
inpAlertText.addEventListener('input', () => {
  clearTimeout(alertTextTimer);
  alertTextTimer = setTimeout(() => ipcRenderer.invoke('settings:update', { alertText: inpAlertText.value }), 400); // 输入防抖 400ms
});
swSnowBurst.addEventListener('change', () => ipcRenderer.invoke('settings:update', { snowBurst: swSnowBurst.checked }));
swSnowIntensify.addEventListener('change', () => ipcRenderer.invoke('settings:update', { snowIntensify: swSnowIntensify.checked }));
// 续修11：画面显隐开关搬到保护界面 HUD（顶栏按钮）
btnCamPreview.addEventListener('click', () => {
  settings.cameraPreview = !settings.cameraPreview;
  ipcRenderer.invoke('settings:update', { cameraPreview: settings.cameraPreview });
  updateCamPreviewBtn();
  applyCamVisibility();
});
segTheme.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  for (const x of segTheme.children) x.classList.remove('active');
  b.classList.add('active');
  ipcRenderer.invoke('settings:update', { snowTheme: b.dataset.v });
});
let cityTimer = null;
inpWeatherCity.addEventListener('input', () => {
  clearTimeout(cityTimer);
  const v = inpWeatherCity.value; // 捕获输入时的值（防抖期间 state 回写会覆盖输入框）
  cityTimer = setTimeout(() => { cityTimer = null; ipcRenderer.invoke('settings:update', { weatherCity: v }); }, 600);
});
btnCheck.addEventListener('click', () => { btnCheck.textContent = '检查中…'; ipcRenderer.send('control:checkupdate'); });
btnWeatherRefresh.addEventListener('click', () => ipcRenderer.send('control:refreshweather')); // 续修10：手动重新获取今日天气
document.getElementById('link-site').addEventListener('click', (e) => { e.preventDefault(); ipcRenderer.send('control:openurl', 'https://atomgit.com/lycheexs/antipeek/releases'); });
btnGodownload.addEventListener('click', () => {
  const up = window.__lastUpdate || {};
  ipcRenderer.send('control:openurl', up.download || up.url || ''); // v1.9.8：下载优先走国内快速通道直链
});

swAutostart.addEventListener('change', async () => {
  await ipcRenderer.invoke('autostart:set', swAutostart.checked);
});
// 定时关闭时段：开关或起止时间任一变化即保存（主进程会立即挂起/恢复）
function pushQuiet() {
  settings.quiet = { on: swQuiet.checked, start: quietStart.value || '22:00', end: quietEnd.value || '07:00' };
  ipcRenderer.invoke('settings:update', { quiet: settings.quiet });
}
swQuiet.addEventListener('change', pushQuiet);
quietStart.addEventListener('change', pushQuiet);
quietEnd.addEventListener('change', pushQuiet);
// 离开自动锁屏：开关/时长任一变化即保存（主进程按这个值计时锁屏）
function setLeaveLabel(minutes) {
  const opt = LEAVE_OPTIONS.find((b) => Math.abs(parseFloat(b.dataset.v) - minutes) < 1e-6);
  const text = opt ? opt.textContent : '5 分钟';
  leaveLockLabel.textContent = text;
  for (const b of LEAVE_OPTIONS) b.setAttribute('aria-selected', String(b === opt));
  leaveLockMin.dataset.value = String(minutes);
}
function openLeaveMenu(open) {
  const willOpen = open === undefined ? leaveLockMenu.hidden : open;
  if (willOpen) {
    // 下方空间不够就向上翻（面板有 overflow，向下会裁掉菜单底部）
    const anchor = leaveLockPopup.getBoundingClientRect();
    const panel = settingsPanel.getBoundingClientRect();
    const need = Math.min(340, LEAVE_OPTIONS.length * 32 + 12);
    leaveLockPopup.classList.toggle('up', anchor.bottom + need > panel.bottom - 8);
  }
  leaveLockMenu.hidden = !willOpen;
  leaveLockPopup.classList.toggle('open', willOpen);
  leaveLockMin.setAttribute('aria-expanded', String(willOpen));
  if (willOpen) {
    const cur = LEAVE_OPTIONS.find((b) => b.getAttribute('aria-selected') === 'true') || LEAVE_OPTIONS[0];
    cur.focus();
    cur.scrollIntoView({ block: 'nearest' });
  }
}
function pushLeaveLock() {
  settings.leaveLock = { on: swLeaveLock.checked, minutes: parseFloat(leaveLockMin.dataset.value) || 5 };
  leaveLockMin.disabled = !settings.leaveLock.on;
  if (leaveLockMin.disabled) openLeaveMenu(false);
  ipcRenderer.invoke('settings:update', { leaveLock: settings.leaveLock });
}
swLeaveLock.addEventListener('change', pushLeaveLock);
leaveLockMin.addEventListener('click', (ev) => {
  ev.stopPropagation();
  if (!leaveLockMin.disabled) openLeaveMenu(leaveLockMenu.hidden);
});
leaveLockMin.addEventListener('keydown', (ev) => {
  if (ev.key === 'ArrowDown' || ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openLeaveMenu(true); }
});
for (const opt of LEAVE_OPTIONS) {
  opt.addEventListener('click', () => {
    setLeaveLabel(parseFloat(opt.dataset.v));
    openLeaveMenu(false);
    leaveLockMin.focus();
    pushLeaveLock();
  });
  opt.addEventListener('keydown', (ev) => {
    const i = LEAVE_OPTIONS.indexOf(opt);
    if (ev.key === 'ArrowDown') { ev.preventDefault(); LEAVE_OPTIONS[Math.min(LEAVE_OPTIONS.length - 1, i + 1)].focus(); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); LEAVE_OPTIONS[Math.max(0, i - 1)].focus(); }
    else if (ev.key === 'Escape') { ev.preventDefault(); openLeaveMenu(false); leaveLockMin.focus(); }
  });
}
// 点面板别处 / Esc 收起菜单（点外面不误选）
document.addEventListener('click', (ev) => {
  if (!leaveLockPopup.contains(ev.target)) openLeaveMenu(false);
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !leaveLockMenu.hidden) { openLeaveMenu(false); leaveLockMin.focus(); }
});

// ---------- 状态渲染 ----------
let srSem = ''; // 上次播报过的语义状态（读屏 live region 只在跃迁时更新，倒计时不播）
ipcRenderer.on('state', (_e, s) => {
  settings.running = s.running;
  // 预览开关跟主进程真实状态同步（渲染进程重载后本地标志不会与主进程脱节）
  if (typeof s.marqueePreview === 'boolean') {
    marqueePreviewOn = s.marqueePreview;
    const pb = document.getElementById('btn-style-preview');
    if (pb) pb.textContent = marqueePreviewOn ? '收起预览' : '预览效果';
  }
  if (typeof s.autostart === 'boolean') swAutostart.checked = s.autostart;
  if (typeof s.updateCheck === 'boolean') swUpdatecheck.checked = s.updateCheck;
  if (typeof s.alertText === 'string' && document.activeElement !== inpAlertText && alertTextTimer === null) inpAlertText.value = s.alertText; // 焦点在输入框/防抖中不回写，避免打断输入
  if (typeof s.snowBurst === 'boolean') swSnowBurst.checked = s.snowBurst;
  if (typeof s.snowIntensify === 'boolean') swSnowIntensify.checked = s.snowIntensify;
  if (typeof s.cameraPreview === 'boolean') { settings.cameraPreview = s.cameraPreview; updateCamPreviewBtn(); applyCamVisibility(); }
  if (typeof s.snowTheme === 'string') { for (const b of segTheme.children) b.classList.toggle('active', b.dataset.v === s.snowTheme); }
  if (typeof s.weatherCity === 'string' && document.activeElement !== inpWeatherCity && cityTimer === null) inpWeatherCity.value = s.weatherCity;
  updateThemeHint(s);
  // 检查更新横幅：available=新版提示；failed=手动检查失败；其余隐藏
  {
    const btnSettings = document.getElementById('btn-settings');
    const upd = s.update || null;
    window.__lastUpdate = upd;
    if (upd && upd.available) {
      updateBanner.hidden = false;
      updateBanner.className = 'update-banner on';
      updateHead.textContent = '新版本 v' + upd.latest + ' 可用（当前 v' + upd.current + '）';
      updateNotes.textContent = upd.notes || '';
      btnGodownload.textContent = /atomgit\.com/.test(upd.download || '') ? '去下载新版本（国内快速通道）' : '去下载新版本';
      btnGodownload.hidden = false;
      if (btnSettings) btnSettings.classList.add('dot');
    } else if (upd && upd.failed) {
      updateBanner.hidden = false;
      updateBanner.className = 'update-banner warn';
      updateHead.textContent = '检查失败（离线或发布平台不可达），稍后再试';
      updateNotes.textContent = '';
      btnGodownload.hidden = true;
      if (btnSettings) btnSettings.classList.remove('dot');
    } else if (upd && upd.manual) {
      updateBanner.hidden = false;
      updateBanner.className = 'update-banner';
      updateHead.textContent = '已是最新版本 v' + upd.current;
      updateNotes.textContent = '';
      btnGodownload.hidden = true;
      if (btnSettings) btnSettings.classList.remove('dot');
    } else {
      updateBanner.hidden = true;
      if (btnSettings && !(upd && upd.available)) btnSettings.classList.remove('dot');
    }
  }
  // v1.0.5：检查更新按钮文案跟主进程真实状态复位（不再卡在"检查中…"）
  if (btnCheck && typeof s.updateChecking === 'boolean') btnCheck.textContent = s.updateChecking ? '检查中…' : '立即检查';
  // v1.9.5：解锁/恢复后的 8 秒摄像头宽限窗内不算"检测不可用"（Hello 释放摄像头期间
  // start 必失败一次，宽限窗里闪红牌是误报——08:49:08 实锤；真坏了 8 秒后照常亮）。
  const dead = s.running && s.detectorDead && !s.suspended && !s.grace;
  statusPill.className = 'pill ' + (!s.running ? 'off' : dead || s.suspended ? 'warn' : s.shieldVisible ? 'shield' : 'on');
  statusPill.textContent = !s.running ? '未开启'
    : s.suspended ? (s.suspendText || '判定已挂起')
    : dead ? '检测不可用'
    : s.shieldVisible ? '已遮挡' : '保护中';
  // 语义状态：变了才写入 live region
  const sem = !s.running ? '保护未开启'
    : s.suspended ? (s.suspendText || '判定已挂起')
    : dead ? '检测不可用'
    : s.shieldVisible ? '已遮挡' : '保护中';
  if (sem !== srSem) { srSem = sem; document.getElementById('sr-status').textContent = sem; }
  btnToggle.textContent = s.running ? '停止保护' : '开启保护';
  metaFaces.textContent = s.running && !s.suspended
    ? `画面 ${s.faceTotal ?? 0} 张脸 · 需遮 ${s.faceCount ?? 0}`
    : '画面 —';
  btnToggle.className = 'hud-btn primary'; // 续修13：顶栏胶囊按钮（蓝底主操作）
  const b2 = document.getElementById('btn-toggle-2');
  if (b2) {
    b2.textContent = s.running ? '停止保护' : '开启保护';
    b2.className = 'big-btn ' + (s.running ? 'off' : 'on');
    b2.onclick = () => ipcRenderer.send(s.running ? 'control:stop' : 'control:start');
  }
  // 挂起中（锁屏/定时关闭）摄像头已让出：UI 与真实流状态保持一致，别把画面假点亮
  if (s.running && !s.suspended && !camActive) startCam();
  if ((!s.running || s.suspended) && camActive) stopCam();
  if (s.suspended && !camActive) metaCam.textContent = '摄像头已让出（' + (s.suspendedBy === 'quiet' ? '定时关闭' : '锁屏') + '）';
  if (dead && camActive) metaCam.textContent = '检测不可用，停止后重试';
  // 续修10：保护入口的状态文案 + 摄像头占位文案（保护未开启 ≠ 摄像头坏了）
  if (protectSub) protectSub.textContent = (s.running ? (s.suspended ? (s.suspendText || '已挂起') : '保护中') : '未开启保护') + ' · 打开保护界面';
  camOffText.textContent = !s.running ? '保护未开启 · 点右上「开启保护」开始防护'
    : s.suspended ? '摄像头已让出（' + (s.suspendedBy === 'quiet' ? '定时关闭' : '锁屏') + '）'
    : '摄像头未开启';
});
ipcRenderer.on('control', (_e, c) => { settings.threshold = c.threshold; });

// ---------- 摄像头流（detector.js 会从这里取帧） ----------
function startCam() {
  camActive = true;
  camOff.style.display = 'none';
  metaCam.textContent = '摄像头：启动中…'; // v1.9.5：别让挂起期的"摄像头已让出"残留到恢复后
}
function stopCam() {
  camActive = false;
  const s = video.srcObject;
  if (s) { for (const t of s.getTracks()) t.stop(); video.srcObject = null; }
  camOff.style.display = 'flex';
  metaCam.textContent = '摄像头：已关闭';
}
// 预览框按摄像头的真实宽高比撑开（画面完整显示，不裁视野），
// 窗口高度经 fitWindow → ui:height 自适应；重连/换流后 metadata 会再次触发
let camResShown = false;
video.addEventListener('loadedmetadata', () => {
  if (!video.videoWidth || !video.videoHeight) return;
  // 分辨率只上报一次：主进程按它把窗口定成 1:1 物理像素（固定不可拖拽）
  if (!camResShown) {
    camResShown = true;
    ipcRenderer.send('cam:info', { width: video.videoWidth, height: video.videoHeight });
  }
  metaCam.textContent = '摄像头：工作中 · ' + video.videoWidth + '×' + video.videoHeight;
});
window.__camState = () => ({ video, camActive, metaCam });

// 检测端的摄像头开关事件：正确显示画面和状态（带实际分辨率）
window.addEventListener('antipeek-cam', (e) => {
  const on = e.detail === true;
  camOff.style.display = on ? 'none' : 'flex';
  metaCam.textContent = on && video.videoWidth
    ? '摄像头：工作中 · ' + video.videoWidth + '×' + video.videoHeight
    : on ? '摄像头：工作中' : '摄像头：已关闭';
});

init();
