// 防窥卫士 — 主界面交互（全屏预览 + 书页式设置面板）
const { ipcRenderer } = require('electron');
const video = document.getElementById('cam');
const camOff = document.getElementById('cam-off');
const statusPill = document.getElementById('status-pill');
const btnToggle = document.getElementById('btn-toggle');
const btnPause = document.getElementById('btn-pause');
const metaCam = document.getElementById('meta-cam');
const metaFaces = document.getElementById('meta-faces');
const segThreshold = document.getElementById('seg-threshold');
const restoreSlider = document.getElementById('restore');
const restoreVal = document.getElementById('restore-val');
const restoreDefaultBtn = document.getElementById('restore-default');
const swCamfail = document.getElementById('sw-camfail');
const swAutostart = document.getElementById('sw-autostart');
const swUpdatecheck = document.getElementById('sw-updatecheck');
const updateBanner = document.getElementById('update-banner');
const updateHead = document.getElementById('update-head');
const updateNotes = document.getElementById('update-notes');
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
  0.6: '稳健：只认清晰明亮的正脸；暗光、侧脸、远距离易漏检。',
  0.45: '标准：平衡档，正常光线下的脸都能认出。',
  0.3: '极灵敏：暗光、侧脸、戴口罩的脸也更容易认出；桌面杂物偶尔被误认，若误遮请回「标准」。',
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

async function init() {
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
  for (const b of segThreshold.children) b.classList.toggle('active', parseFloat(b.dataset.v) === settings.threshold);
  updateThresholdHint(settings.threshold);
}

// ---------- 事件 ----------
btnToggle.addEventListener('click', () => {
  ipcRenderer.send(settings.running ? 'control:stop' : 'control:start');
});
// 暂停/恢复：运行中点=暂停 5 分钟（对数据讨论的主打档），暂停中点=立即恢复保护
let lastPauseClick = 0;
btnPause.addEventListener('click', () => {
  const now = Date.now();
  if (now - lastPauseClick < 400) return; // 防连点：双击不会瞬间把暂停变成恢复（UI 审🟡4）
  lastPauseClick = now;
  if (settings.paused) ipcRenderer.send('control:resume');
  else ipcRenderer.send('control:pause', 300);
});
document.getElementById('btn-close').addEventListener('click', () => window.close());
document.getElementById('btn-min').addEventListener('click', () => ipcRenderer.send('win:minimize')); // 最小化到任务栏（原来和 × 一样直接关窗=假按钮）
// 书页式设置面板：右上角「设置」翻出，× 收起
function togglePanel(open) {
  settingsPanel.classList.toggle('open', open);
  document.body.classList.toggle('panel-open', open); // v1.0.1：面板打开时顶部 HUD 让出拖拽区（否则 × 被 drag region 抢走命中）
  btnSettings.textContent = open ? '收起' : '设置';
}
btnSettings.addEventListener('click', () => togglePanel(!settingsPanel.classList.contains('open')));
document.getElementById('btn-panel-close').addEventListener('click', () => togglePanel(false));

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
swUpdatecheck.addEventListener('change', () => ipcRenderer.send('settings:update', { updateCheck: swUpdatecheck.checked }));
document.getElementById('btn-checkupdate').addEventListener('click', (e) => { e.currentTarget.textContent = '检查中…'; ipcRenderer.send('control:checkupdate'); });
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
  settings.paused = s.paused;
  if (typeof s.autostart === 'boolean') swAutostart.checked = s.autostart;
  if (typeof s.updateCheck === 'boolean') swUpdatecheck.checked = s.updateCheck;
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
  // v1.9.5：解锁/恢复后的 8 秒摄像头宽限窗内不算"检测不可用"（Hello 释放摄像头期间
  // start 必失败一次，宽限窗里闪红牌是误报——08:49:08 实锤；真坏了 8 秒后照常亮）。
  const dead = s.running && s.detectorDead && !s.paused && !s.suspended && !s.grace;
  statusPill.className = 'pill ' + (!s.running ? 'off' : dead || s.paused || s.suspended ? 'paused' : s.shieldVisible ? 'shield' : 'on');
  const fmtRemain = (sec) => Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); // 统一 M:SS，同一次暂停内不换格式（UI 审🟡7）
  statusPill.textContent = !s.running ? '未开启'
    : s.suspended ? (s.suspendText || '判定已挂起')
    : dead ? '检测不可用'
    : s.paused ? (s.pausedManual ? '已暂停（手动）' : `已暂停 ${fmtRemain(s.pausedRemain)}`)
    : s.shieldVisible ? '已遮挡' : '保护中';
  // 语义状态（不带倒计时数字）：变了才写入 live region，避免暂停期间每秒连播
  const sem = !s.running ? '保护未开启'
    : s.suspended ? (s.suspendText || '判定已挂起')
    : dead ? '检测不可用'
    : s.paused ? '已暂停'
    : s.shieldVisible ? '已遮挡' : '保护中';
  if (sem !== srSem) { srSem = sem; document.getElementById('sr-status').textContent = sem; }
  btnToggle.textContent = s.running ? '停止保护' : '开启保护';
  // 暂停档位按钮：运行中=暂停 5 分钟（主打的讨论档），暂停中=恢复保护，未运行=隐藏
  btnPause.textContent = s.paused ? '恢复保护' : '暂停 5 分钟';
  btnPause.className = s.paused ? 'hud-btn pause-active' : 'hud-btn';
  // 挂起态（锁屏/定时关闭）点了也没效果（pauseFor 有 suspended 守卫）→ 直接不显示，避免静默空操作
  btnPause.style.display = s.running && !s.suspended ? '' : 'none';
  // 暂停中判定挂起：人脸计数是暂停瞬间的旧值，不展示避免误导
  metaFaces.textContent = s.running && !s.suspended && !s.paused
    ? `画面 ${s.faceTotal ?? 0} 张脸 · 需遮 ${s.faceCount ?? 0}`
    : '画面 —';
  btnToggle.className = 'big-btn ' + (s.running ? 'off' : 'on');
  // 挂起中（锁屏/定时关闭）摄像头已让出：UI 与真实流状态保持一致，别把画面假点亮
  if (s.running && !s.suspended && !camActive) startCam();
  if ((!s.running || s.suspended) && camActive) stopCam();
  if (s.suspended && !camActive) metaCam.textContent = '摄像头已让出（' + (s.suspendedBy === 'quiet' ? '定时关闭' : '锁屏') + '）';
  if (dead && camActive) metaCam.textContent = '检测不可用，停止后重试';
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
