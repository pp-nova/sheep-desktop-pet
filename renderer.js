const { ipcRenderer } = require('electron');
let hideMenuTimer = null;

// 桌宠元素
const pet = document.getElementById('pet');
const taskBubble = document.getElementById('task-bubble'); // 统一气泡：日常说话 + WorkBuddy 状态提示共用
const yarnEl = document.getElementById('yarn-ball');       // 毛线球道具（第二梯队）
const yarnBody = yarnEl ? yarnEl.querySelector('.yarn-body') : null;

// 统一气泡的自动隐藏计时（日常说话 + 任务提示共用）
let bubbleTimer = null;
const TASK_BUBBLE_MS = 8000; // 任务气泡停留时长

// 状态变量
let lastInteractionTime = Date.now();
let isDragging = false;
let startDragX = 0;
let startDragY = 0;
let offsetX, offsetY;
let currentState = 'normal';
let lastClickTime = 0;
let danceCount = 0;
const DANCE_THRESHOLD = 3;
const CLICK_TIMEOUT = 500;
const DRAG_THRESHOLD = 5;
// 点击区分：单击延迟起跳；双击窗口内第二次点击 = 打开对话；起跳后再点 = 二段跳
const DOUBLE_CLICK_MS = 260;
let pendingJumpTimer = null;   // 单击待起跳的延时器
let lastGroundClickAt = 0;     // 上一次地面单击的时间戳（用于双击判定）
let lastMousePosition = { x: 0, y: 0 };
// ===== 眼珠转动：平时自己转动，鼠标在屏幕上时朝鼠标方向看 =====
const eyePupils = document.getElementById('pet-pupils');
// 限幅：以 100px 显示尺寸计，眼白半宽约 1.8px、瞳孔半径约 1.2px，水平最多 ±0.6px 才不会跑出眼窝
const EYE_RANGE_X = 0.6;
const EYE_RANGE_Y = 1.0;
let eyeAutoTimer = null;
let eyeMouseActiveUntil = 0;
let eyeLastUpdate = 0;

// ===== 待机微动作：伸懒腰 / 打瞌睡 / 抖毛（只在空闲时随机触发）=====
const IDLE_STATES = ['stretching', 'nodding', 'shaking'];
let idleActionType = null;      // 当前正在播放的微动作，null=无
let idleTimer = null;           // 本次微动作结束定时器
let idleNextAt = 0;             // 下一次可触发的时间戳
let idleWakeArmedAt = 0;        // 打瞌睡惊醒判定的生效时间（触发后给宽限期）
const IDLE_WAKE_DIST = 95;      // 鼠标进入该距离（px）惊醒打瞌睡

function isIdleAction() {
  return IDLE_STATES.indexOf(currentState) !== -1;
}

// 结束微动作并回到正常状态；可附带一句收尾台词
function stopIdleAction(say) {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  idleActionType = null;
  if (isIdleAction()) changeState('normal');
  if (say) speak(say);
}

function setEyeOffset(dx, dy) {
  if (!eyePupils) return;
  eyePupils.style.setProperty('--eye-x', dx.toFixed(2) + 'px');
  eyePupils.style.setProperty('--eye-y', dy.toFixed(2) + 'px');
}

function randomEyeMove() {
  if (Date.now() >= eyeMouseActiveUntil) {
    const dirs = [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1], [-1, 1], [1, -1]];
    const d = dirs[Math.floor(Math.random() * dirs.length)];
    setEyeOffset(d[0] * EYE_RANGE_X, d[1] * EYE_RANGE_Y);
  }
  eyeAutoTimer = setTimeout(randomEyeMove, 1500 + Math.random() * 2200);
}

// 全屏鼠标坐标：主进程全局轮询推送，不受窗口点击穿透/焦点影响，覆盖整个屏幕
ipcRenderer.on('global-cursor', (event, pos) => {
  if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
    lastMousePosition.x = pos.x;
    lastMousePosition.y = pos.y;
    // 眼珠朝鼠标方向看（全屏范围）；节流避免高频写样式
    const now = Date.now();
    if (eyePupils && now - eyeLastUpdate > 90) {
      const rect = pet.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = pos.x - cx;
      const dy = pos.y - cy;
      const dist = Math.hypot(dx, dy);
      if (dist > 6) {
        setEyeOffset((dx / dist) * EYE_RANGE_X, (dy / dist) * EYE_RANGE_Y);
        eyeMouseActiveUntil = now + 1400;
        eyeLastUpdate = now;
      }
      // 打瞌睡时鼠标靠近 → 惊醒（宽限期后生效，避免刚闭眼就被自己鼠标位置吵醒）
      if (currentState === 'nodding' && now >= idleWakeArmedAt && dist < 120) {
        stopIdleAction('咦？被你发现啦~');
      }
    }
    // 拨球：玩球时鼠标划过球体，把鼠标移动速度传给球（全屏坐标，不受穿透影响）
    if (yarnActive) puffYarn(pos.x, pos.y, now);
  }
});
if (eyePupils) eyeAutoTimer = setTimeout(randomEyeMove, 1200);
// 桌宠被（重新）显示时：归位右下角（隐藏恢复 / 重新拉起都走这里）
ipcRenderer.on('pet-shown', () => {
  try {
    if (yarnActive) stopPlayYarn();
    if (followMouseEnabled) stopFollowMouse();
    if (currentState === 'flying') stopFlying();
    if (pendingJumpTimer !== null) { clearTimeout(pendingJumpTimer); pendingJumpTimer = null; }
    if (jumpPhase > 0) { jumpPhase = 0; if (jumpRAF) { cancelAnimationFrame(jumpRAF); jumpRAF = null; } }
    clearPetPosition();
    cornerSnapEnabled = true;
    snapToScreenCorner();
    startCornerSnap();
    if (currentState !== 'flying') changeState('normal');
  } catch (e) { /* 归位失败不影响显示 */ }
});
let hoverMenuContainer = null;
let flyingClickCandidate = false; // 打滚中按下宠物：标记候选点击，mouseup 判定结束
let suppressJumpOnClick = false;  // 跟随时点击仅用于停止跟随，不触发跳跃
let suppressJumpAfterDrag = false; // 拖拽后松开：抑制 click 触发的跳跃
let suppressClickAfterMenuClose = false; // 菜单打开时点击小羊仅关闭菜单，不触发跳跃/拖拽

// ===== 二段跳系统 =====
let jumpPhase = 0;          // 0=地面, 1=一段跳中, 2=二段跳翻滚中
let jumpRAF = null;
let jumpBase = { left: 0, top: 0 };  // 起跳点（也是最终落地"原地"）
let rollStartTop = 0;                // 二段跳触发时的高度
let jumpT0 = 0;
const JUMP_UP_MS = 300;     // 一段跳上升时长
const JUMP_DOWN_MS = 320;   // 一段跳下落时长
const JUMP_PEAK = 95;       // 一段跳最高点 px
const ROLL_UP_MS = 240;     // 二段跳再上升时长
const ROLL_DOWN_MS = 460;   // 二段跳翻滚下落时长
const ROLL_PEAK = 70;       // 二段跳再抬升 px

// ===== 鼠标跟随系统 =====
let followMouseEnabled = false;   // 跟随鼠标开关
let followRAF = null;
let followPos = { left: 0, top: 0 }; // 逻辑位置（不含 hop 抖动，杜绝漂移累积）
let followFacing = 1;             // 朝向：1=面朝右 / -1=面朝左（只翻水平，不倒过来）
const FOLLOW_SPEED = 1.1;         // 移动速度 px/帧（更缓慢走来，固定不受鼠标速度影响）
const FOLLOW_DEADZONE = 16;       // 到达目标的判定距离

// 撒娇打滚（原"飞行"）：小羊留在原地翻滚打滚，不用蛛丝/锚点
let flyRAF = null;
let flyAngle = 0;                      // 打滚相位（弧度，0~2π 循环）
let flyOrigin = null;                  // 打滚前位置（结束点，原地）
let petBaseScale = 1;

// 打滚参数（可调）
const FLY_SPEED = 0.045;       // 打滚相位速度（每帧弧度，缓慢可爱）
const ROLL_TILT_DEG = 22;      // 左右翻滚最大倾角
const ROLL_SHIFT_X = 16;       // 左右挪动幅度 px
const ROLL_HOP_Y = 6;          // 上下轻弹幅度 px

// ===== 毛线球互动（第二梯队）：鼠标拨球 → 球滚动 → 小羊追球顶回 =====
let yarnActive = false;          // 玩毛线球模式开关
let yarnRAF = null;
let yarnPos = { x: 0, y: 0 };    // 球心坐标（屏幕坐标，窗口左上角为原点）
let yarnVel = { x: 0, y: 0 };    // 球速度 px/帧
let yarnAngle = 0;               // 球滚动角度（度）
let yarnRadius = 20;             // 球半径（直径 40）
let yarnGroundY = 0;             // 地面 y（球心落地高度）
let yarnPetX = 0;                // 玩球时小羊的逻辑 x（左边缘）
let yarnFacing = 1;              // 玩球朝向
let yarnNudgeUntil = 0;          // 顶球扑击姿态结束时刻
let yarnHitCooldown = 0;         // 顶球冷却，避免连顶
let yarnHitCount = 0;            // 顶球次数（用于偶尔说话）
let yarnLastCursor = { x: 0, y: 0, t: 0 }; // 上一次鼠标位置/时间，用于算拨球速度
const YARN_GRAVITY = 0.55;       // 重力 px/帧²
const YARN_BOUNCE = 0.58;        // 触地反弹系数
const YARN_GROUND_FRICTION = 0.93; // 触地水平摩擦
const YARN_AIR_FRICTION = 0.995;   // 空气阻力
const YARN_MAX_SPEED = 22;       // 球速上限
const YARN_CHASE_SPEED = 1.7;    // 小羊追球速度 px/帧
const YARN_PET_FLOOR_OFFSET = 6; // 小羊脚底相对球落地线的下移量（贴地）
const YARN_PUFF_COOLDOWN = 90;   // 拨球节流 ms

// L2 状态与吸附配置（全局，避免 DOMContentLoaded 内调用时变量未初始化）
let followWindowEnabled = false; // 跟随 WorkBuddy 窗口（高级模式，默认关）
let cornerSnapEnabled = true;    // 屏幕右下角常驻（跨平台免权限，默认开）
let cornerSnapTimer = null;
let snapPauseUntil = 0;
const SNAP_MARGIN = 24;       // 桌宠与角落/窗口边的间距
const SNAP_PAUSE_MS = 10000;  // 拖拽后暂停吸附的时长
const CORNER_INTERVAL = 3000; // 右下角定位轮询间隔 ms

// 工具配置
let currentToolsConfig = {
  position1: 'calc',
  position2: 'screenshot',
  position3: 'help',
  position4: 'clock'
};

function safeGetSettings() {
  try {
    const settings = ipcRenderer.sendSync('get-settings');
    if (!settings) {
      console.warn('收到空设置，使用默认值');
      return {
        tools: {
          position1: 'calc',
          position2: 'screenshot',
          position3: 'help',
          position4: 'clock'
        }
      };
    }
    return settings;
  } catch (error) {
    console.error('同步获取设置失败:', error);
    return {
      tools: {
        position1: 'calc',
        position2: 'screenshot',
        position3: 'help',
        position4: 'clock'
      }
    };
  }
}

// 设置是否忽略鼠标事件
function setIgnoreMouseEvents(ignore, options = { forward: true }) {
  ipcRenderer.send('set-ignore-mouse-events', ignore, options);
}

// 获取工具图标
function getToolIcon(toolType) {
  switch (toolType) {
    case 'calc': return '🧮';
    case 'screenshot': return '📷';
    case 'clock': return '⏰';
    case 'help': return '❓';
    case 'note': return '📝';
    default: return '🔧';
  }
}

// 处理工具点击
function handleToolClick(toolType) {
  switch (toolType) {
    case 'calc':
      openSystemCalculator();
      break;
    case 'screenshot':
      takeSystemScreenshot();
      break;
    case 'clock':
      const now = new Date();
      speak(`现在时间: ${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`);
      break;
    case 'help':
      speak('我是你的桌面宠物助手！');
      break;
    case 'note':
      speak('便签功能正在开发中...');
      break;
  }
  hideHoverMenu();
}

// 初始化悬浮菜单 - 修改为环绕宠物的4个工具按钮
function initHoverMenu() {
  // 如果已存在，先移除
  const existingMenu = document.getElementById('hover-menu-container');
  if (existingMenu) {
    document.body.removeChild(existingMenu);
  }
  
  // 按用户要求：去除小羊周围的 4 个功能球，仅保留一个隐藏的空容器以兼容其它引用
  hoverMenuContainer = document.createElement('div');
  hoverMenuContainer.id = 'hover-menu-container';
  hoverMenuContainer.style.display = 'none';
  hoverMenuContainer.style.position = 'fixed';
  hoverMenuContainer.style.width = '0px';
  hoverMenuContainer.style.height = '0px';
  hoverMenuContainer.style.pointerEvents = 'none';
  hoverMenuContainer.style.zIndex = '999';
  document.body.appendChild(hoverMenuContainer);
  // 不再创建任何工具按钮（4 个功能球已移除）
}

// 打开系统记事本
function openNotepad() {
  const platform = process.platform;
  if (platform === 'win32') {
    ipcRenderer.send('open-system-app', 'notepad.exe');
    speak('打开记事本！');
  } else if (platform === 'darwin') {
    ipcRenderer.send('open-system-app', 'TextEdit');
    speak('打开记事本！');
  } else {
    ipcRenderer.send('open-system-app', 'gedit');
    speak('打开记事本！');
  }
}

// 打开系统计算器
function openSystemCalculator() {
  const platform = process.platform;
  
  if (platform === 'win32') {
    ipcRenderer.send('open-system-app', 'calc.exe');
    speak('打开系统计算器！');
  } else if (platform === 'darwin') {
    ipcRenderer.send('open-system-app', 'Calculator.app');
    speak('打开系统计算器！');
  } else if (platform === 'linux') {
    ipcRenderer.send('open-system-app', 'gnome-calculator');
    speak('打开系统计算器！');
  } else {
    speak('抱歉，无法打开系统计算器');
  }
}

// 调用系统截图工具
function takeSystemScreenshot() {
  const platform = process.platform;
  
  if (platform === 'win32') {
    ipcRenderer.send('open-system-app', 'SnippingTool.exe');
    speak('打开系统截图工具！');
  } else if (platform === 'darwin') {
    ipcRenderer.send('take-system-screenshot');
    speak('正在截图...');
  } else if (platform === 'linux') {
    ipcRenderer.send('open-system-app', 'gnome-screenshot');
    speak('打开系统截图工具！');
  } else {
    speak('抱歉，无法调用系统截图工具');
  }
}

// 创建菜单按钮
function createMenuButton(id, emoji, color, onClick) {
  const button = document.createElement('div');
  button.id = id;
  button.className = 'hover-menu-button';
  button.innerHTML = emoji;
  button.style.backgroundColor = color;
  button.style.color = 'white';
  button.style.cursor = 'pointer';
  button.style.fontSize = '20px';
  button.style.boxShadow = '0 2px 5px rgba(0,0,0,0.2)';
  button.style.transition = 'transform 0.2s';
  button.style.width = '40px';
  button.style.height = '40px';
  button.style.borderRadius = '50%';
  button.style.display = 'flex';
  button.style.justifyContent = 'center';
  button.style.alignItems = 'center';
  button.style.position = 'absolute';
  button.style.pointerEvents = 'auto';
  
  button.addEventListener('mouseenter', () => {
    button.style.transform = 'scale(1.1)';
  });
  
  button.addEventListener('mouseleave', () => {
    button.style.transform = 'scale(1)';
  });
  
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  
  return button;
}

// 显示悬浮菜单 —— 已移除 4 个功能球，不再显示；保留函数体避免其它调用点报错
function showHoverMenu() {
  return;

  const petRect = pet.getBoundingClientRect();
  const petCenterX = petRect.left + petRect.width / 2;
  const petCenterY = petRect.top + petRect.height / 2;
  
  hoverMenuContainer.style.left = (petCenterX - 100) + 'px';
  hoverMenuContainer.style.top = (petCenterY - 100) + 'px';
  hoverMenuContainer.style.display = 'block';
  
  const radius = 80;
  const buttons = hoverMenuContainer.querySelectorAll('.hover-menu-button');
  
  // 固定4个位置
  const positions = [
    { angle: Math.PI, name: 'left' },      // 左侧
    { angle: Math.PI * 1.5, name: 'top' }, // 顶部
    { angle: 0, name: 'right' },           // 右侧
    { angle: Math.PI * 0.5, name: 'bottom' } // 底部
  ];
  
  buttons.forEach((button, index) => {
    if (index < 4) {
      const pos = positions[index];
      const x = radius * Math.cos(pos.angle);
      const y = radius * Math.sin(pos.angle);
      
      button.style.left = `calc(50% + ${x}px - 20px)`;
      button.style.top = `calc(50% + ${y}px - 20px)`;
      button.style.pointerEvents = 'auto';  // 允许点击
    }
  });
}

// 隐藏悬浮菜单
function hideHoverMenu() {
  // 清除任何隐藏定时器
  if (hideMenuTimer) {
    clearTimeout(hideMenuTimer);
    hideMenuTimer = null;
  }
  
  hoverMenuContainer.style.display = 'none';
  
  const petRect = pet.getBoundingClientRect();
  const isOverPet = (
    lastMousePosition.x >= petRect.left && 
    lastMousePosition.x <= petRect.right && 
    lastMousePosition.y >= petRect.top && 
    lastMousePosition.y <= petRect.bottom
  );
  
  if (!isOverPet) {
    setIgnoreMouseEvents(true, { forward: true });
  }
}

// 屏幕右下角常驻（全平台、免权限：桌宠贴屏幕右下角，WorkBuddy 最大化时视觉上贴合）
function snapToScreenCorner() {
  if (!cornerSnapEnabled) return;
  if (followWindowEnabled) return;      // 跟随窗口模式优先
  if (isDragging) return;
  if (Date.now() < snapPauseUntil) return;
  const petW = pet.offsetWidth || 100;
  const petH = pet.offsetHeight || 100;
  pet.style.left = (window.innerWidth - petW - SNAP_MARGIN) + 'px';
  pet.style.top = (window.innerHeight - petH - SNAP_MARGIN) + 'px';
  repositionTaskBubbleIfVisible(); // 宠物移动，气泡跟着走
}

function startCornerSnap() {
  if (cornerSnapTimer) return;
  snapToScreenCorner(); // 立即定位一次
  cornerSnapTimer = setInterval(snapToScreenCorner, CORNER_INTERVAL);
}

function stopCornerSnap() {
  if (cornerSnapTimer) {
    clearInterval(cornerSnapTimer);
    cornerSnapTimer = null;
  }
}

// ========== 位置记忆（用户拖走后停住，重启仍保持） ==========
const PET_POS_KEY = 'deskpet.userPosition';

// 保存当前宠物位置到 localStorage
function rememberPetPosition() {
  try {
    const rect = pet.getBoundingClientRect();
    localStorage.setItem(PET_POS_KEY, JSON.stringify({
      left: Math.round(rect.left),
      top: Math.round(rect.top)
    }));
  } catch (e) {
    // localStorage 不可用（隐私模式等）时静默忽略
  }
}

// 恢复上次保存的位置；成功返回 true
function restorePetPosition() {
  try {
    const raw = localStorage.getItem(PET_POS_KEY);
    if (!raw) return false;
    const pos = JSON.parse(raw);
    if (typeof pos.left === 'number' && typeof pos.top === 'number') {
      pet.style.left = pos.left + 'px';
      pet.style.top = pos.top + 'px';
      return true;
    }
  } catch (e) { /* 损坏数据忽略 */ }
  return false;
}

// 清除保存的位置（用户主动"回右下角"时调用）
function clearPetPosition() {
  try { localStorage.removeItem(PET_POS_KEY); } catch (e) { /* ignore */ }
}

// L2: 监听 WorkBuddy 工作状态（hooks 驱动，主进程转发）
ipcRenderer.on('trigger-state', (event, state) => {
  // 飞行/跳跃中不打断：这些是用户主动触发的动画，常驻直到自然结束
  if (currentState === 'flying' || jumpPhase > 0) return;
  // 玩球中收到工作信号：停球归位，让工作状态接管
  if (yarnActive) stopPlayYarn();

  // 工作信号优先：微动作立刻让路
  if (idleActionType) stopIdleAction();

  // 重置无聊计时，避免被 checkState 覆盖
  lastInteractionTime = Date.now();

  switch (state) {
    case 'idle':
      changeState('normal');
      break;
    case 'thinking':
      changeState('thinking');
      speak('让我想想...');
      break;
    case 'working':
      changeState('working');
      break;
    case 'happy':
      changeState('happy'); // 完成后开心跳一下
      // 完成播报交给任务气泡（"✅ 任务完成：xxx"）；300ms 内没气泡（Stop 没带文本）再补一句
      pendingBubbleFallback('搞定啦！');
      revertToNormal(3000);
      break;
    case 'failed':
      changeState('failed');
      pendingBubbleFallback('出错了！');
      revertToNormal(4000);
      break;
    case 'sleeping':
      changeState('sleeping');
      speak('呼...我先睡会儿');
      break;
    case 'attention':
      changeState('attention');
      speak('有情况！');
      break;
    case 'flying':
      startFlying(); // HTTP/hook 触发倒吊圆锥摆飞行
      break;
  }
});

// 状态带气泡时的"说话兜底"：气泡 300ms 内到达就闭嘴，否则补一句口语
let bubbleFallbackTimer = null;
function pendingBubbleFallback(phrase) {
  if (bubbleFallbackTimer) clearTimeout(bubbleFallbackTimer);
  bubbleFallbackTimer = setTimeout(() => {
    // 此刻还没有任务气泡显示 → 用说话泡泡补一句
    if (!taskBubble || taskBubble.style.display !== 'block') {
      speak(phrase);
    }
    bubbleFallbackTimer = null;
  }, 300);
}

// L3: 任务文字气泡（hooks 抓取用户消息/工具名 → 主进程转发 → 这里显示）
ipcRenderer.on('trigger-text', (event, text) => {
  if (!text) return;
  showTaskBubble(text);
});

// 显示任务气泡：跟随宠物上方，8 秒后自动隐藏（统一气泡入口）
function showBubble(text, duration) {
  if (!taskBubble || !text) return;
  taskBubble.textContent = text;
  positionBubble();
  taskBubble.style.display = 'block';
  // 气泡已接管播报，取消"说话兜底"
  if (bubbleFallbackTimer) {
    clearTimeout(bubbleFallbackTimer);
    bubbleFallbackTimer = null;
  }
  // 重置自动隐藏计时
  if (bubbleTimer) clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(hideBubble, duration || 3000);
}

// 气泡跟随宠物定位（宠物上方，防溢出屏幕）
function positionBubble() {
  if (!taskBubble) return;
  const petRect = pet.getBoundingClientRect();
  const bubbleW = taskBubble.offsetWidth || 160;
  const bubbleH = taskBubble.offsetHeight || 40;
  let left = petRect.left + petRect.width / 2 - 20; // 气泡左缘对齐宠物中偏右
  let top = petRect.top - bubbleH - 14;
  // 防止气泡溢出屏幕右侧
  if (left + bubbleW > window.innerWidth - 8) {
    left = window.innerWidth - bubbleW - 8;
  }
  if (left < 8) left = 8;
  // 防止溢出屏幕顶部（宠物在角落时气泡上移，兜底放宠物下方）
  if (top < 8) top = petRect.bottom + 14;
  taskBubble.style.left = left + 'px';
  taskBubble.style.top = top + 'px';
}

// 隐藏气泡
function hideBubble() {
  if (taskBubble) taskBubble.style.display = 'none';
}

// 任务提示入口（WorkBuddy 状态，8 秒）：复用统一气泡
function showTaskBubble(text) {
  showBubble(text, TASK_BUBBLE_MS);
}

// 兼容旧调用：说话泡泡隐藏 = 统一气泡隐藏
function hideSpeechBubble() {
  hideBubble();
}

// 气泡可见时重新定位（宠物被吸附/拖拽移动后调用）
function repositionTaskBubbleIfVisible() {
  if (taskBubble && taskBubble.style.display === 'block') {
    positionBubble();
  }
}

// 跟随 WorkBuddy 窗口（高级模式）：主进程推来窗口边界 → 贴到右下角
ipcRenderer.on('snap-position', (event, bounds) => {
  if (!followWindowEnabled) return;
  if (isDragging) return;        // 拖拽时不动它
  if (Date.now() < snapPauseUntil) return;   // 刚拖拽完，暂停吸附
  const petW = pet.offsetWidth || 100;
  const petH = pet.offsetHeight || 100;
  pet.style.left = (bounds.x + bounds.width - petW - SNAP_MARGIN) + 'px';
  pet.style.top = (bounds.y + bounds.height - petH - SNAP_MARGIN) + 'px';
  repositionTaskBubbleIfVisible();
});

// 初始化
window.addEventListener('DOMContentLoaded', () => {
  // 初始定位：每次（重新）拉起都自动出现在屏幕右下角，不恢复上次位置
  clearPetPosition();
  cornerSnapEnabled = true;
  snapToScreenCorner();

  // 安全地获取设置
  let settings;
  try {
    settings = ipcRenderer.sendSync('get-settings');
    if (!settings || typeof settings !== 'object') {
      throw new Error('收到无效的设置数据');
    }
  } catch (error) {
    console.error('获取设置失败:', error);
    settings = {
      tools: {
        position1: 'calc',
        position2: 'screenshot',
        position3: 'help',
        position4: 'clock'
      }
    };
  }
  
  // 初始化交互
  initInteractions();
  
  // 初始化悬浮菜单
  initHoverMenu();

  // 屏幕右下角常驻（跨平台免权限的视觉融合方案）——用户自定义过位置则不启动
  if (cornerSnapEnabled) {
    startCornerSnap();
  }
  
  // 初始化状态检查
  setInterval(checkState, 5000);
  setInterval(randomAction, 30000);
  // 待机微动作：每 5 秒检查一次是否空闲可触发
  idleNextAt = Date.now() + 20000;
  setInterval(playIdleAction, 5000);

  // 微动作动画的缩放基准（与用户设置的桌宠尺寸一致）
  if (settings.petSize) {
    petBaseScale = settings.petSize / 100;
    pet.style.setProperty('--pet-scale', String(petBaseScale));
  }

  // 鼠标事件
  pet.addEventListener('mouseenter', () => {
    if (currentState === 'flying' || followMouseEnabled || jumpPhase > 0) return; // 飞行/跟随/跳跃中不显示 hover 菜单
    setIgnoreMouseEvents(false);
    showHoverMenu();
  });
  
  pet.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    showContextMenu(event.clientX, event.clientY);
  });
  
  document.addEventListener('mousemove', (e) => {
    lastMousePosition.x = e.clientX;
    lastMousePosition.y = e.clientY;

    // 跟随中：鼠标在宠物上时临时关闭穿透（这样点击左键才能停跟随），否则保持穿透
    if (followMouseEnabled) {
      const petRect = pet.getBoundingClientRect();
      const isOverPet = (
        e.clientX >= petRect.left &&
        e.clientX <= petRect.right &&
        e.clientY >= petRect.top &&
        e.clientY <= petRect.bottom
      );
      setIgnoreMouseEvents(!isOverPet, { forward: true });
      return;
    }
    // 跳跃中：不弹 hover 菜单，保持穿透让鼠标事件顺畅
    if (jumpPhase > 0) return;
    
    // 打滚中：鼠标在宠物上时关闭穿透（可点击结束打滚），不在则保持穿透
    // 不显示 hover 菜单，避免点击时误触发；同时强制清理已显示的菜单
    if (currentState === 'flying') {
      if (hoverMenuContainer && hoverMenuContainer.style.display !== 'none') {
        hoverMenuContainer.style.display = 'none';
        if (hideMenuTimer) { clearTimeout(hideMenuTimer); hideMenuTimer = null; }
      }
      const petRect = pet.getBoundingClientRect();
      const isOverPet = (
        e.clientX >= petRect.left && 
        e.clientX <= petRect.right && 
        e.clientY >= petRect.top && 
        e.clientY <= petRect.bottom
      );
      setIgnoreMouseEvents(!isOverPet, { forward: true });
      return;
    }
    
    if (isDragging) return;
    
    const contextMenuVisible = document.getElementById('context-menu') !== null;
    if (contextMenuVisible) return;
    
    const petRect = pet.getBoundingClientRect();
    const isOverPet = (
      e.clientX >= petRect.left && 
      e.clientX <= petRect.right && 
      e.clientY >= petRect.top && 
      e.clientY <= petRect.bottom
    );
    
    let isOverMenuButton = false;
    if (hoverMenuContainer && hoverMenuContainer.style.display !== 'none') {
      const buttons = hoverMenuContainer.querySelectorAll('.hover-menu-button');
      for (const button of buttons) {
        const buttonRect = button.getBoundingClientRect();
        if (
          e.clientX >= buttonRect.left && 
          e.clientX <= buttonRect.right && 
          e.clientY >= buttonRect.top && 
          e.clientY <= buttonRect.bottom
        ) {
          isOverMenuButton = true;
          break;
        }
      }
    }
    
    if (isOverPet || isOverMenuButton) {
      // 鼠标在宠物或按钮上，显示菜单并取消任何隐藏定时器
      if (hoverMenuContainer && hoverMenuContainer.style.display === 'none') {
        showHoverMenu();
      }
      
      // 取消任何已存在的隐藏定时器
      if (hideMenuTimer) {
        clearTimeout(hideMenuTimer);
        hideMenuTimer = null;
      }
    } else if (!isOverPet && !isOverMenuButton && hoverMenuContainer && hoverMenuContainer.style.display !== 'none') {
      // 鼠标不在宠物或按钮上，如果没有活动的定时器，启动一个2秒的定时器
      if (!hideMenuTimer) {
        hideMenuTimer = setTimeout(() => {
          hideHoverMenu();
          hideMenuTimer = null;
        }, 2000); // 2秒后隐藏菜单
      }
    }
    
    const shouldIgnore = !(isOverPet || isOverMenuButton || contextMenuVisible);
    setIgnoreMouseEvents(shouldIgnore, { forward: true });
  });
});

// 初始化交互功能
function initInteractions() {
  document.addEventListener('dragstart', (e) => {
    if (e.target === pet) {
      e.preventDefault();
    }
  });
  
  pet.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation(); // 防止事件传播
    if (currentState === 'flying') return; // 打滚中右键不打断，点击或按键结束
    setIgnoreMouseEvents(false);
    console.log('右键菜单触发'); // 添加调试信息
    showContextMenu(e.clientX, e.clientY);
  });

  pet.addEventListener('mousedown', (e) => {
    // 只响应左键开始拖拽；右键(button=2)交给 contextmenu 处理，避免右键开菜单后
    // 左键点菜单项的 mouseup 被误判为拖拽结束，触发 changeState('normal') 把飞行打断
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setIgnoreMouseEvents(false);

    // 菜单打开时点击小羊：捕获阶段的 closeMenuOnOutsideClick 已置位，
    // 这次按下只用于关菜单，不启动拖拽
    if (suppressClickAfterMenuClose) return;

    // 打滚中：按下宠物 = 准备结束打滚（点击才解除），不启动拖拽
    if (currentState === 'flying') {
      flyingClickCandidate = true;
      return;
    }

    // 跳跃中：按下作为二段跳候选，不启动拖拽（mouseup 时若未移动则触发二段跳）
    if (jumpPhase > 0) {
      return;
    }

    // 微动作中按下：立刻让路，本次按下不启动拖拽（避免拖动时残留点头/伸懒腰）
    if (idleActionType) {
      stopIdleAction();
      idleNextAt = Date.now() + 25000 + Math.random() * 25000;
      return;
    }

    // 跟随中按下左键：只停止跟随，本次点击不再触发跳跃/拖拽
    // （用户要求"跟随鼠标时点击左键停止跟随"）
    if (followMouseEnabled) {
      stopFollowMouse();
      suppressJumpOnClick = true;
      // 兜底：若 click 事件因窗口/鼠标移动未触发，短时后自动清除抑制标志
      setTimeout(() => { suppressJumpOnClick = false; }, 400);
      return;
    }

    startDragX = e.clientX;
    startDragY = e.clientY;
    offsetX = e.clientX - pet.getBoundingClientRect().left;
    offsetY = e.clientY - pet.getBoundingClientRect().top;
    isDragging = true;

    if (hoverMenuContainer) {
      hideHoverMenu();
    }
  });
  
  document.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    
    let newLeft = e.clientX - offsetX;
    let newTop = e.clientY - offsetY;
    
    const screenWidth = window.screen.width;
    const screenHeight = window.screen.height;
    const visibleThreshold = 0.2;
    const minX = -pet.offsetWidth * (1 - visibleThreshold);
    const minY = -pet.offsetHeight * (1 - visibleThreshold);
    const maxX = screenWidth - pet.offsetWidth * visibleThreshold;
    const maxY = screenHeight - pet.offsetHeight * visibleThreshold;
    
    newLeft = Math.max(minX, Math.min(newLeft, maxX));
    newTop = Math.max(minY, Math.min(newTop, maxY));
    
    pet.style.left = newLeft + 'px';
    pet.style.top = newTop + 'px';
    repositionTaskBubbleIfVisible(); // 拖拽中气泡跟随
    
    if (currentState !== 'happy' && 
        (Math.abs(e.clientX - startDragX) > DRAG_THRESHOLD || 
         Math.abs(e.clientY - startDragY) > DRAG_THRESHOLD)) {
      changeState('happy');
      speak('谢谢你摸我~');
      lastInteractionTime = Date.now();
    }
  });
  
  document.addEventListener('mouseup', (e) => {
    // 打滚中：点屏幕任意位置结束打滚（不要求点中宠物）
    if (currentState === 'flying') {
      if (e.button === 0) {
        flyingClickCandidate = false;
        stopFlying();
      }
      return;
    }
    if (!isDragging) return;

    const dragDistanceX = Math.abs(e.clientX - startDragX);
    const dragDistanceY = Math.abs(e.clientY - startDragY);
    const wasDragged = dragDistanceX > DRAG_THRESHOLD || dragDistanceY > DRAG_THRESHOLD;

    isDragging = false;

    if (wasDragged) {
      // 拖动后松开不跳跃：抑制紧随其后的 click 事件
      suppressJumpAfterDrag = true;
      setTimeout(() => { suppressJumpAfterDrag = false; }, 400);
      // 用户手动拖走后：永久停在新位置（不再被右下角轮询拉回），并记住位置供下次启动恢复
      if (followWindowEnabled) {
        // 跟随窗口模式下仍保留 10 秒暂停（窗口移动后重新贴合），不改变用户显式选择的模式
        snapPauseUntil = Date.now() + SNAP_PAUSE_MS;
      } else {
        cornerSnapEnabled = false;
        stopCornerSnap();
        rememberPetPosition();
      }
      setTimeout(() => { if (currentState !== 'flying') changeState('normal'); }, 500);
    }
    // 未拖动时的点击交给 click 事件处理（避免与 click 监听器双重触发跳跃）

    const petRect = pet.getBoundingClientRect();
    const isOverPet = (
      e.clientX >= petRect.left && 
      e.clientX <= petRect.right && 
      e.clientY >= petRect.top && 
      e.clientY <= petRect.bottom
    );
    
    if (isOverPet && hoverMenuContainer) {
      showHoverMenu();
    } else if (!isOverPet) {
      setIgnoreMouseEvents(true, { forward: true });
    }
  });
  
  pet.addEventListener('click', (e) => {
    if (isDragging) return;
    e.stopPropagation();
    // 拖拽后松开：这次 click 是拖拽的尾巴，不跳跃
    if (suppressJumpAfterDrag) {
      suppressJumpAfterDrag = false;
      return;
    }
    // 菜单打开时（或刚被这次点击关闭）：只关菜单，不跳跃
    if (document.getElementById('context-menu') || suppressClickAfterMenuClose) {
      suppressClickAfterMenuClose = false;
      hideContextMenu();
      return;
    }
    // 跟随中的那一次点击只用于停止跟随，不跳跃
    if (suppressJumpOnClick) {
      suppressJumpOnClick = false;
      return;
    }
    // 打滚中点击 = 结束打滚（handlePetClick 会触发 happy/dance，打滚中不响应）
    if (currentState === 'flying') {
      stopFlying();
      return;
    }
    handlePetClick(e);
  });
}

// 处理点击宠物
//  - 地面快速双击（<260ms）→ 打开小羊助理对话框
//  - 地面单击 → 延时 260ms 后一段跳（留出双击判定窗口）
//  - 玩球中单击 → 退出玩球；玩球中双击 → 停球并打开助理
//  - 起跳后（jumpPhase=1）再点 → 二段跳翻滚
function handlePetClick(e) {
  const now = Date.now();
  lastInteractionTime = now;
  lastClickTime = now;
  // 点击优先：若在微动作中则让路，并推迟下次触发
  if (idleActionType) { stopIdleAction(); idleNextAt = now + 25000 + Math.random() * 25000; }

  // 跟随中点击：先停下跟随再跳
  if (followMouseEnabled) stopFollowMouse();

  // 已在空中：点击 = 二段跳（起跳后再点）
  if (jumpPhase === 1) {
    startSecondJump();
    return;
  }
  // 翻滚中：忽略，等落地
  if (jumpPhase === 2) return;

  // 地面点击：双击判定
  const isDoubleClick = pendingJumpTimer !== null && now - lastGroundClickAt < DOUBLE_CLICK_MS;
  if (isDoubleClick) {
    // 快速双击 → 取消待执行动作，打开助理对话框
    clearTimeout(pendingJumpTimer);
    pendingJumpTimer = null;
    lastGroundClickAt = 0;
    if (yarnActive) stopPlayYarn();
    openAssistantChat();
    return;
  }

  // 第一次单击：记录时间，延时执行（给双击留判定窗口）
  lastGroundClickAt = now;
  if (pendingJumpTimer !== null) clearTimeout(pendingJumpTimer);
  pendingJumpTimer = setTimeout(() => {
    pendingJumpTimer = null;
    // 玩球中单击 = 退出玩球；否则 = 一段跳
    if (yarnActive) stopPlayYarn();
    else startFirstJump();
  }, DOUBLE_CLICK_MS);
}

// 双击小羊 → 通知主进程弹出助理对话窗口
function openAssistantChat() {
  // 主窗口恢复点击穿透，避免挡住对话窗口的操作
  setIgnoreMouseEvents(true, { forward: true });
  if (hoverMenuContainer) hideHoverMenu();
  ipcRenderer.send('open-chat-window');
  speak('我来陪你聊~ 🐑');
}

// ===== 一段跳 =====
function startFirstJump() {
  if (currentState === 'flying') return;
  const rect = pet.getBoundingClientRect();
  jumpBase.left = parseFloat(pet.style.left) || rect.left;
  jumpBase.top = parseFloat(pet.style.top) || rect.top;

  jumpPhase = 1;
  stopCornerSnap();     // 跳跃期间暂停右下角吸附
  isDragging = false;
  changeState('jump');
  speak('跳！空中再点我一下试试~');

  jumpT0 = performance.now();
  if (jumpRAF) cancelAnimationFrame(jumpRAF);
  jumpRAF = requestAnimationFrame(jumpLoop);
}

// ===== 二段跳（翻滚）=====
function startSecondJump() {
  if (jumpPhase !== 1) return;
  // 记录当前高度作为二段跳起点；jumpBase 保持为原始起跳点，落地时回到原地
  rollStartTop = parseFloat(pet.style.top) || pet.getBoundingClientRect().top;

  jumpPhase = 2;
  changeState('roll');
  speak('二段跳！翻滚啦~');

  jumpT0 = performance.now();
}

// 跳跃主循环：一段跳抛物线 + 二段跳 360° 翻滚
function jumpLoop(now) {
  if (jumpPhase === 0) { jumpRAF = null; return; }

  const elapsed = now - jumpT0;
  let y = jumpBase.top;
  let rotate = 0;
  let finished = false;

  if (jumpPhase === 1) {
    const dur = JUMP_UP_MS + JUMP_DOWN_MS;
    if (elapsed >= dur) {
      // 一段跳落地 —— 如果此时没有二段跳，恢复待机
      finished = true;
    } else {
      const p = elapsed < JUMP_UP_MS
        ? elapsed / JUMP_UP_MS                          // 0→1 上升
        : 1 - (elapsed - JUMP_UP_MS) / JUMP_DOWN_MS;    // 1→0 下落
      // sin 曲线：顶点速度为 0，更像抛物线
      y = jumpBase.top - JUMP_PEAK * Math.sin(p * Math.PI / 2);
      rotate = 5 * Math.sin(p * Math.PI); // 轻微摆动
    }
  } else if (jumpPhase === 2) {
    const dur = ROLL_UP_MS + ROLL_DOWN_MS;
    if (elapsed >= dur) {
      finished = true;
    } else {
      // 从二段跳触发高度再往上翻，最终落回原始起跳点 jumpBase.top（原地）
      // 球面滚动由 CSS 4 帧图负责，这里只算抛物线高度
      const rollPeak = rollStartTop - ROLL_PEAK;
      if (elapsed < ROLL_UP_MS) {
        const p = elapsed / ROLL_UP_MS;
        y = rollStartTop - ROLL_PEAK * Math.sin(p * Math.PI / 2);
      } else {
        const p = (elapsed - ROLL_UP_MS) / ROLL_DOWN_MS;
        // 从翻滚顶点平滑落回起跳点（而不是停在半空）
        y = rollPeak + (jumpBase.top - rollPeak) * (1 - Math.cos(p * Math.PI / 2));
      }
    }
  }

  if (finished) {
    pet.style.left = jumpBase.left + 'px';
    pet.style.top = jumpBase.top + 'px';
    // 团身阶段的缩小要归位；强制回流让缩放立即生效，避免切回 normal 时过渡拖尾。
    pet.style.transition = 'none';
    pet.style.transform = `scale(${petBaseScale})`;
    void pet.offsetWidth; // 强制同步回流，使上述 transform 立即提交且无过渡
    pet.style.transition = '';
    jumpPhase = 0;
    jumpRAF = null;
    changeState('normal');
    // 跳跃结束恢复右下角吸附（仅当之前处于吸附模式）
    if (cornerSnapEnabled && !followMouseEnabled) startCornerSnap();
    return;
  }

  pet.style.left = jumpBase.left + 'px';
  pet.style.top = y + 'px';
  // 二段跳：站立小羊蜷成圆球，团身滚动靠 8 帧图（CSS curl-roll，脸从后向前翻出），
  // 球体适当小于站立尺寸（0.82 倍）；一段跳绕 Z 轴轻微摆动。
  if (jumpPhase === 2) {
    pet.style.transform = `scale(${petBaseScale * 0.82})`;
  } else {
    pet.style.transform = `scale(${petBaseScale}) rotate(${rotate}deg)`;
  }
  repositionTaskBubbleIfVisible();
  jumpRAF = requestAnimationFrame(jumpLoop);
}

// ===== 鼠标跟随：在自己周围一定半径内一蹦一跳跟随 =====
function startFollowMouse() {
  if (followMouseEnabled) return;
  if (currentState === 'flying' || jumpPhase > 0) return;
  if (yarnActive) stopPlayYarn();
  if (idleActionType) stopIdleAction();
  const rect = pet.getBoundingClientRect();
  followPos.left = parseFloat(pet.style.left) || rect.left;
  followPos.top = parseFloat(pet.style.top) || rect.top;
  followMouseEnabled = true;
  stopCornerSnap();
  setIgnoreMouseEvents(true, { forward: true }); // 跟随时保持穿透，鼠标事件能持续被捕获
  if (hoverMenuContainer && hoverMenuContainer.style.display !== 'none') {
    hoverMenuContainer.style.display = 'none';
  }
  // 跟随期间始终处于走路状态（一蹦一跳）
  changeState('walking');
  if (followRAF) cancelAnimationFrame(followRAF);
  followRAF = requestAnimationFrame(followLoop);
  speak('我来跟着你啦~');
}

function stopFollowMouse() {
  if (!followMouseEnabled) return;
  followMouseEnabled = false;
  if (followRAF) { cancelAnimationFrame(followRAF); followRAF = null; }
  // 落定到逻辑位置，去掉残留的 hop 偏移
  pet.style.left = followPos.left + 'px';
  pet.style.top = followPos.top + 'px';
  pet.style.transform = `scale(${petBaseScale})`;
  if (jumpPhase === 0) changeState('normal');
}

function followLoop() {
  if (!followMouseEnabled) return;

  const w = pet.offsetWidth || 100;
  const h = pet.offsetHeight || 100;

  // 目标 = 鼠标位置，不限范围（全屏跟随）
  // 用固定速度接近目标：与鼠标移动快慢无关，纯粹匀速走
  const tx = lastMousePosition.x;
  const ty = lastMousePosition.y;
  const cx = followPos.left + w / 2;   // 用逻辑位置算，不用 getBoundingClientRect
  const cy = followPos.top + h / 2;
  const dx = tx - cx;
  const dy = ty - cy;
  const dist = Math.sqrt(dx * dx + dy * dy);

  if (dist > FOLLOW_DEADZONE) {
    const step = Math.min(dist, FOLLOW_SPEED);
    followPos.left += dx / dist * step;
    followPos.top += dy / dist * step;
    // 朝鼠标所在的水平方向转身；|dx| 太小时保持原朝向，避免垂直移动时左右抖动
    if (Math.abs(dx) > 4) followFacing = dx < 0 ? -1 : 1;
  }
  // 限制逻辑位置在屏幕范围内
  followPos.left = Math.max(0, Math.min(followPos.left, window.innerWidth - w));
  followPos.top = Math.max(0, Math.min(followPos.top, window.innerHeight - h));

  // 位置平滑写入：不叠加上下 hop（那是"卡住抖动"的来源），
  // 走路的抬脚/落地动作交给 CSS 的 4 帧动画（pet-walk）。
  // 关键：用双参数 scale(facing, 1) 只翻水平 X，Y 恒为正 —— 朝鼠标转身但绝不倒过来。
  // （旧代码写 scale(负值) 单参数会 X/Y 同时翻 => 旋转180° => "倒过来"）
  pet.style.left = followPos.left + 'px';
  pet.style.top = followPos.top + 'px';
  pet.style.transform = `scale(${petBaseScale * followFacing}, ${petBaseScale})`;
  if (currentState !== 'walking') changeState('walking');

  repositionTaskBubbleIfVisible();
  followRAF = requestAnimationFrame(followLoop);
}

// 状态检查
function checkState() {
  // 飞行/跳跃/玩球中不打断
  if (currentState === 'flying' || jumpPhase > 0 || yarnActive) return;

  const currentTime = Date.now();
  const timeSinceLastInteraction = currentTime - lastInteractionTime;
  
  if (timeSinceLastInteraction > 30000 && currentState !== 'bored' ) {
    changeState('bored');
    speak('好无聊啊...');
  }
}

// 随机动作
function randomAction() {
  if (currentState === 'normal' && jumpPhase === 0 && !yarnActive) {
    const actions = [
      () => {
        danceCount++;
        if (danceCount >= DANCE_THRESHOLD) {
          danceCount = 0;
          changeState('angry');
          speak('都说了我不想跳舞了！😠');
          revertToNormal(3000);
        } else {
          changeState('dance');
          speak('看我跳舞！');
          revertToNormal(3000);
        }
      },
      () => {
        speak('今天天气真好！');
        setTimeout(() => hideSpeechBubble(), 3000);
      },
      () => {
        pet.style.transform = `scale(${petBaseScale}) rotate(360deg)`;
        setTimeout(() => {
          pet.style.transform = `scale(${petBaseScale})`;
        }, 1000);
      }
    ];
    
    const randomIndex = Math.floor(Math.random() * actions.length);
    actions[randomIndex]();
    lastInteractionTime = Date.now();
  }
}


// 临时状态结束后回到 normal；打滚中忽略（flying 常驻直到点击结束，不被 setTimeout 打断）
function revertToNormal(delay) {
  setTimeout(() => {
    if (currentState !== 'flying') changeState('normal');
  }, delay);
}

// 改变状态（所有状态切换的统一入口：进入非微动作状态时先清理微动作定时器，防止到期误伤）
function changeState(state) {
  if (IDLE_STATES.indexOf(state) === -1 && idleActionType) {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    idleActionType = null;
  }
  pet.className = state;
  currentState = state;
}

// ===== 待机微动作调度器 =====
function canPlayIdle() {
  if (jumpPhase > 0 || isDragging || followMouseEnabled || yarnActive || currentState === 'flying') return false;
  if (hoverMenuContainer && hoverMenuContainer.style.display !== 'none' && hoverMenuContainer.style.display !== '') return false;
  const menu = document.getElementById('context-menu');
  if (menu) return false;
  if (taskBubble && taskBubble.style.display === 'block') return false;
  return currentState === 'normal' || currentState === 'bored';
}

function playIdleAction() {
  if (!canPlayIdle()) return;
  if (Date.now() < idleNextAt) return;
  const types = ['stretching', 'nodding', 'shaking'];
  const pick = types[Math.floor(Math.random() * types.length)];
  idleActionType = pick;
  lastInteractionTime = Date.now();
  changeState(pick);

  const lines = {
    stretching: '哈啊——伸个懒腰~',
    nodding: '呼…呼…（打瞌睡）',
    shaking: '抖抖毛，精神啦~'
  };
  speak(lines[pick]);

  if (pick === 'nodding') {
    idleWakeArmedAt = Date.now() + 1500; // 1.5 秒后才允许被鼠标惊醒
    idleTimer = setTimeout(() => stopIdleAction('嗯…睡醒啦！'), 12000); // 最多打盹 12 秒
  } else if (pick === 'shaking') {
    idleTimer = setTimeout(() => stopIdleAction(), 1900); // 4 次抖动 ≈ 1.8 秒
  } else {
    idleTimer = setTimeout(() => stopIdleAction(), 2500); // 伸懒腰 2.4 秒
  }
  // 下次触发间隔：25~50 秒，避免打扰
  idleNextAt = Date.now() + 25000 + Math.random() * 25000;
}

// 交互发生时调用：让路并推迟下次微动作
function yieldIdleForInteraction() {
  if (idleActionType) stopIdleAction();
  idleNextAt = Date.now() + 25000 + Math.random() * 25000;
}

// ========== 撒娇打滚（原倒挂飞行）：小羊留在原地翻滚打滚 ==========
function startFlying() {
  if (currentState === 'flying') return; // 已在打滚中不重复触发
  if (yarnActive) stopPlayYarn();              // 停止玩球
  if (followMouseEnabled) stopFollowMouse();   // 停止跟随
  if (jumpPhase > 0) {                          // 取消跳跃
    if (jumpRAF) { cancelAnimationFrame(jumpRAF); jumpRAF = null; }
    jumpPhase = 0;
  }
  const rect = pet.getBoundingClientRect();
  flyOrigin = { left: parseFloat(pet.style.left) || rect.left, top: parseFloat(pet.style.top) || rect.top };

  // 隐藏 hover 菜单
  if (hoverMenuContainer && hoverMenuContainer.style.display !== 'none') {
    hoverMenuContainer.style.display = 'none';
    if (hideMenuTimer) { clearTimeout(hideMenuTimer); hideMenuTimer = null; }
  }

  stopCornerSnap();
  isDragging = false;
  flyingClickCandidate = false;

  ipcRenderer.send('fly-focus');

  // 打滚中按任意键也能结束
  const flyKeyDown = (e) => {
    if (currentState === 'flying') {
      document.removeEventListener('keydown', flyKeyDown);
      stopFlying();
    }
  };
  document.addEventListener('keydown', flyKeyDown);

  flyAngle = 0;

  changeState('flying');
  speak('好痒好痒~ 撒娇打滚啦！再点一下停下');
  if (flyRAF) cancelAnimationFrame(flyRAF);
  flyRAF = requestAnimationFrame(flyLoop);
}

// 撒娇打滚：原地左右翻滚 + 轻弹跳，不移动出起飞位置
function flyLoop() {
  if (currentState !== 'flying') return;

  flyAngle += FLY_SPEED;
  if (flyAngle > Math.PI * 2) flyAngle -= Math.PI * 2;

  const baseLeft = flyOrigin ? flyOrigin.left : (parseFloat(pet.style.left) || 0);
  const baseTop = flyOrigin ? flyOrigin.top : (parseFloat(pet.style.top) || 0);

  // 左右翻滚摆动 + 轻微上下弹跳，幅度都很小，像在原地撒娇打滚
  const tilt = ROLL_TILT_DEG * Math.sin(flyAngle);
  const shiftX = ROLL_SHIFT_X * Math.sin(flyAngle);
  const hopY = ROLL_HOP_Y * Math.abs(Math.sin(flyAngle * 2));

  pet.style.left = (baseLeft + shiftX) + 'px';
  pet.style.top = (baseTop - hopY) + 'px';
  pet.style.transform = `scale(${petBaseScale}) rotate(${tilt}deg)`;

  flyRAF = requestAnimationFrame(flyLoop);
}

function stopFlying() {
  if (currentState !== 'flying') return;

  if (flyRAF) { cancelAnimationFrame(flyRAF); flyRAF = null; }

  // 恢复点击穿透
  setIgnoreMouseEvents(true, { forward: true });

  flyingClickCandidate = false;

  // 落地前先把旋转归零且不走过渡，避免 22°→0° 反向回弹
  pet.style.transition = 'none';
  changeState('normal');
  pet.style.transform = `scale(${petBaseScale})`;
  void pet.offsetWidth; // 强制回流，让归零立即生效
  pet.style.transition = '';

  // 回到原地：恢复到打滚起点位置（不回右下角）
  if (flyOrigin) {
    pet.style.left = flyOrigin.left + 'px';
    pet.style.top = flyOrigin.top + 'px';
    flyOrigin = null;
  }

  // 恢复角落吸附轮询（仅当打滚前处于角落吸附模式；用户拖拽过则保持原样）
  startCornerSnap();
  speak('打滚好开心~ 🐑');
}

// ==================== 毛线球互动（第二梯队） ====================
// 玩法：右键开启后球落在地面，鼠标划过把球拨飞；小羊匀速追球、追上顶一记，
// 球再弹开——形成"你拨它、羊追它"的来回。物理轻量，不依赖任何外部库。

function startPlayYarn() {
  if (yarnActive) return;
  // 与其他模式互斥
  if (followMouseEnabled) stopFollowMouse();
  if (currentState === 'flying') stopFlying();
  if (pendingJumpTimer !== null) { clearTimeout(pendingJumpTimer); pendingJumpTimer = null; }
  if (jumpPhase > 0) { jumpPhase = 0; if (jumpRAF) { cancelAnimationFrame(jumpRAF); jumpRAF = null; } }
  if (idleActionType) stopIdleAction();
  stopCornerSnap();
  setIgnoreMouseEvents(true, { forward: true }); // 全程穿透，鼠标事件靠全屏坐标捕获
  if (hoverMenuContainer && hoverMenuContainer.style.display !== 'none') hoverMenuContainer.style.display = 'none';

  const W = window.innerWidth;
  const H = window.innerHeight;
  const petW = pet.offsetWidth || 100;
  yarnGroundY = H - 34 - yarnRadius;             // 球落地时球心高度（离屏幕底 34px）

  const petLeft = parseFloat(pet.style.left);
  const petTop = parseFloat(pet.style.top);
  yarnPetX = Number.isFinite(petLeft) ? petLeft : (W - petW - 24);
  if (Number.isFinite(petTop)) yarnPetX = Math.min(yarnPetX, W - petW);

  // 球出生在小羊前方一点、贴近地面，给个轻轻的初速度
  yarnFacing = 1;
  yarnPos.x = Math.min(W - yarnRadius - 8, yarnPetX + petW + 46);
  yarnPos.y = yarnGroundY;
  yarnVel.x = -2.2;  // 朝小羊方向滚，开局就引发追逐
  yarnVel.y = -3.2;  // 轻微弹起
  yarnAngle = 0;
  yarnHitCount = 0;
  yarnNudgeUntil = 0;
  yarnHitCooldown = 0;
  yarnLastCursor = { x: lastMousePosition.x, y: lastMousePosition.y, t: Date.now() };

  yarnActive = true;
  if (yarnEl) yarnEl.classList.add('visible');
  changeState('chasing');
  pet.style.transform = `scale(${petBaseScale}, ${petBaseScale})`;
  if (yarnRAF) cancelAnimationFrame(yarnRAF);
  yarnRAF = requestAnimationFrame(yarnLoop);
  speak('来玩毛线球啦！拨它试试~ 🧶');
}

function stopPlayYarn() {
  if (!yarnActive) return;
  yarnActive = false;
  if (yarnRAF) { cancelAnimationFrame(yarnRAF); yarnRAF = null; }
  if (yarnEl) { yarnEl.classList.remove('visible'); yarnEl.classList.remove('hit'); }
  pet.style.transition = 'none';
  changeState('normal');
  pet.style.transform = `scale(${petBaseScale})`;
  void pet.offsetWidth;
  pet.style.transition = '';
  setIgnoreMouseEvents(true, { forward: true });
  startCornerSnap();
  speak('不玩啦，回去趴着~ 🐑');
}

// 鼠标拨球：由 global-cursor 每 16ms 调用。用鼠标位移估算速度，划过球体即施力。
function puffYarn(mx, my, now) {
  const dt = now - yarnLastCursor.t;
  yarnLastCursor.t = now;
  const rawVx = mx - yarnLastCursor.x;
  const rawVy = my - yarnLastCursor.y;
  yarnLastCursor.x = mx;
  yarnLastCursor.y = my;
  if (dt <= 0) return;
  // 命中判定：鼠标落在球心附近（略放大，方便拨）
  const dx = mx - yarnPos.x;
  const dy = my - yarnPos.y;
  const hitR = yarnRadius + 24;
  if (dx * dx + dy * dy > hitR * hitR) return;
  if (now < yarnHitCooldown && now < yarnNudgeUntil) return; // 顶球扑击中，避免打架
  if (now - (yarnLastCursor.puffAt || 0) < YARN_PUFF_COOLDOWN) return;
  yarnLastCursor.puffAt = now;
  // 归一化到"每帧"速度（16ms≈1帧），再限幅
  const scale = 16 / Math.max(8, dt);
  let vx = rawVx * scale * 0.55;
  let vy = rawVy * scale * 0.5 - 1.2; // 略带上抛，拨起来更活泼
  vx = Math.max(-YARN_MAX_SPEED, Math.min(YARN_MAX_SPEED, vx));
  vy = Math.max(-YARN_MAX_SPEED, Math.min(YARN_MAX_SPEED, vy));
  // 鼠标几乎没动时给个轻推，让"戳一下"也有反馈
  if (Math.abs(vx) < 0.6 && Math.abs(vy) < 0.6) {
    vx = (yarnPos.x <= mx ? -1 : 1) * 1.6;
    vy = -2.4;
  }
  yarnVel.x += vx;
  yarnVel.y += vy;
  const sp = Math.hypot(yarnVel.x, yarnVel.y);
  if (sp > YARN_MAX_SPEED) {
    yarnVel.x = yarnVel.x / sp * YARN_MAX_SPEED;
    yarnVel.y = yarnVel.y / sp * YARN_MAX_SPEED;
  }
}

function yarnNudge() {
  const now = Date.now();
  if (now < yarnHitCooldown) return;
  const petW = pet.offsetWidth || 100;
  const sheepCx = yarnPetX + petW / 2;
  const dir = yarnPos.x >= sheepCx ? 1 : -1; // 球在哪侧就往哪侧顶飞
  yarnVel.x = dir * (7 + Math.random() * 3);
  yarnVel.y = -7.5 - Math.random() * 2;
  yarnFacing = dir;
  yarnNudgeUntil = now + 320;       // 扑击姿态 320ms
  yarnHitCooldown = now + 720;      // 0.72 秒内不重复顶
  yarnHitCount++;
  if (yarnEl) {
    yarnEl.classList.remove('hit');
    void yarnEl.offsetWidth;
    yarnEl.classList.add('hit');
  }
  if (yarnHitCount % 3 === 1) {
    const lines = ['接着！', '看我的~', '别跑呀！', '再来！🧶'];
    speak(lines[Math.floor(Math.random() * lines.length)]);
  }
}

function yarnLoop() {
  if (!yarnActive) return;
  const W = window.innerWidth;
  const petW = pet.offsetWidth || 100;
  const petH = pet.offsetHeight || 100;
  const now = Date.now();

  // ---------- 球的物理 ----------
  yarnVel.y += YARN_GRAVITY;
  yarnPos.x += yarnVel.x;
  yarnPos.y += yarnVel.y;

  // 左右墙反弹
  if (yarnPos.x < yarnRadius) { yarnPos.x = yarnRadius; yarnVel.x = Math.abs(yarnVel.x) * 0.8; }
  if (yarnPos.x > W - yarnRadius) { yarnPos.x = W - yarnRadius; yarnVel.x = -Math.abs(yarnVel.x) * 0.8; }
  // 地面反弹 + 摩擦
  if (yarnPos.y >= yarnGroundY) {
    yarnPos.y = yarnGroundY;
    if (yarnVel.y > 0) yarnVel.y = -yarnVel.y * YARN_BOUNCE;
    if (Math.abs(yarnVel.y) < 1.1) yarnVel.y = 0;  // 静止阈值，避免抖动
    yarnVel.x *= YARN_GROUND_FRICTION;
    if (Math.abs(yarnVel.x) < 0.15) yarnVel.x = 0;
  }
  yarnVel.x *= YARN_AIR_FRICTION;
  // 滚动角度跟随水平速度
  yarnAngle += yarnVel.x * 1.6;

  if (yarnEl) {
    yarnEl.style.left = (yarnPos.x - yarnRadius) + 'px';
    yarnEl.style.top = (yarnPos.y - yarnRadius) + 'px';
    if (yarnBody) yarnBody.style.transform = `rotate(${yarnAngle}deg)`;
  }

  // ---------- 小羊追球 ----------
  const sheepCx = yarnPetX + petW / 2;
  const dxBall = yarnPos.x - sheepCx;
  const adx = Math.abs(dxBall);
  const pounce = now < yarnNudgeUntil;

  if (!pounce && adx > petW * 0.36 + yarnRadius * 0.5) {
    // 追：匀速靠近，不因鼠标/球速度快慢改变步伐
    const step = Math.min(adx, YARN_CHASE_SPEED);
    yarnPetX += Math.sign(dxBall) * step;
    if (Math.abs(dxBall) > 3) yarnFacing = dxBall < 0 ? -1 : 1;
    if (currentState !== 'chasing') changeState('chasing');
  } else if (!pounce) {
    // 追上了：顶一记
    yarnNudge();
  }
  // 扑击结束回追球姿态
  if (pounce && now >= yarnNudgeUntil && currentState !== 'chasing') changeState('chasing');

  // 位置限制在屏幕内
  yarnPetX = Math.max(0, Math.min(yarnPetX, W - petW));
  const petTop = yarnGroundY + yarnRadius - petH + YARN_PET_FLOOR_OFFSET;
  pet.style.left = yarnPetX + 'px';
  pet.style.top = petTop + 'px';
  pet.style.transform = `scale(${petBaseScale * yarnFacing}, ${petBaseScale})`;
  repositionTaskBubbleIfVisible();

  yarnRAF = requestAnimationFrame(yarnLoop);
}

// 桌宠日常说话：统一气泡，3 秒后自动隐藏
function speak(text) {
  showBubble(text, 3000);
}

// 显示自定义右键菜单
function showContextMenu(x, y) {
  setIgnoreMouseEvents(false);
  
  const existingMenu = document.getElementById('context-menu');
  if (existingMenu) {
    document.body.removeChild(existingMenu);
  }
  
  const contextMenu = document.createElement('div');
  contextMenu.id = 'context-menu';
  contextMenu.style.position = 'fixed';  // 确保位置是固定的
  contextMenu.style.left = x + 'px';
  contextMenu.style.top = y + 'px';
  contextMenu.style.width = '200px';     // 设置固定宽度（容纳"角色垂直圆环绕圈"）
  contextMenu.style.backgroundColor = 'white';
  contextMenu.style.boxShadow = '0 2px 10px rgba(0,0,0,0.2)';
  contextMenu.style.borderRadius = '4px';
  contextMenu.style.zIndex = '2500';
  
  const settingsOption = document.createElement('div');
  settingsOption.className = 'context-menu-option';
  settingsOption.textContent = '设置';
  settingsOption.style.padding = '8px 15px';
  settingsOption.style.cursor = 'pointer';
  settingsOption.style.fontSize = '14px';
  settingsOption.addEventListener('click', () => {
    hideContextMenu();
    ipcRenderer.send('open-settings');
  });

  // 打开记事本
  const notepadOption = document.createElement('div');
  notepadOption.className = 'context-menu-option';
  notepadOption.textContent = '📝 打开记事本';
  notepadOption.style.padding = '8px 15px';
  notepadOption.style.cursor = 'pointer';
  notepadOption.style.fontSize = '14px';
  notepadOption.addEventListener('click', () => {
    hideContextMenu();
    openNotepad();
  });

  // 唤起 WorkBuddy（L1 伴随联动）
  const wbOption = document.createElement('div');
  wbOption.className = 'context-menu-option';
  wbOption.textContent = '🚀 唤起 WorkBuddy';
  wbOption.style.padding = '8px 15px';
  wbOption.style.cursor = 'pointer';
  wbOption.style.fontSize = '14px';
  wbOption.addEventListener('click', () => {
    hideContextMenu();
    ipcRenderer.send('open-workbuddy');
    changeState('happy');
    speak('WorkBuddy 来了！');
    revertToNormal(2000);
  });

  // 撒娇打滚：原地翻滚打滚，持续到点击/按任意键结束
  const flyOption = document.createElement('div');
  flyOption.className = 'context-menu-option';
  flyOption.textContent = '🐑 撒娇打滚';
  flyOption.style.padding = '8px 15px';
  flyOption.style.cursor = 'pointer';
  flyOption.style.fontSize = '14px';
  flyOption.addEventListener('click', () => {
    hideContextMenu();
    startFlying();
  });

  // 玩毛线球（第二梯队）：鼠标拨球、小羊追球顶球，再点菜单关闭
  const yarnOption = document.createElement('div');
  yarnOption.className = 'context-menu-option';
  yarnOption.textContent = yarnActive ? '🧶 玩毛线球: 关' : '🧶 玩毛线球';
  yarnOption.style.padding = '8px 15px';
  yarnOption.style.cursor = 'pointer';
  yarnOption.style.fontSize = '14px';
  yarnOption.addEventListener('click', () => {
    hideContextMenu();
    if (yarnActive) stopPlayYarn(); else startPlayYarn();
  });

  // 跟随鼠标开关：一定区域内一蹦一跳跟随鼠标
  const followOption = document.createElement('div');
  followOption.className = 'context-menu-option';
  followOption.textContent = followMouseEnabled ? '🐑 跟随鼠标: 开' : '🐑 跟随鼠标: 关';
  followOption.style.padding = '8px 15px';
  followOption.style.cursor = 'pointer';
  followOption.style.fontSize = '14px';
  followOption.addEventListener('click', () => {
    hideContextMenu();
    if (followMouseEnabled) {
      stopFollowMouse();
    } else {
      startFollowMouse();
    }
  });

  // 跟随 WorkBuddy 窗口开关（高级模式：Windows 免权限 / macOS 需辅助功能授权）
  const snapOption = document.createElement('div');
  snapOption.className = 'context-menu-option';
  snapOption.textContent = followWindowEnabled ? '📌 跟随 WorkBuddy: 开' : '📌 跟随 WorkBuddy: 关';
  snapOption.style.padding = '8px 15px';
  snapOption.style.cursor = 'pointer';
  snapOption.style.fontSize = '14px';
  snapOption.addEventListener('click', () => {
    hideContextMenu();
    followWindowEnabled = !followWindowEnabled;
    ipcRenderer.send('set-snap', followWindowEnabled);
    if (followWindowEnabled) {
      stopCornerSnap(); // 跟随窗口时停掉右下角轮询
    } else {
      startCornerSnap(); // 恢复右下角常驻
    }
  });

  // 回右下角（拖走后想归位时一键回去，并清除自定义位置记忆）
  const cornerOption = document.createElement('div');
  cornerOption.className = 'context-menu-option';
  cornerOption.textContent = '🏠 回右下角';
  cornerOption.style.padding = '8px 15px';
  cornerOption.style.cursor = 'pointer';
  cornerOption.style.fontSize = '14px';
  cornerOption.addEventListener('click', () => {
    hideContextMenu();
    if (followMouseEnabled) stopFollowMouse();
    clearPetPosition();
    cornerSnapEnabled = true;
    if (followWindowEnabled) {
      followWindowEnabled = false;      // 回右下角时退出跟随模式
      ipcRenderer.send('set-snap', false);
    }
    snapToScreenCorner();               // 立即归位
    startCornerSnap();                  // 恢复轮询
  });

  // 隐藏桌宠（进程保活，可从托盘唤回）
  const hideOption = document.createElement('div');
  hideOption.className = 'context-menu-option';
  hideOption.textContent = '🙈 隐藏桌宠';
  hideOption.style.padding = '8px 15px';
  hideOption.style.cursor = 'pointer';
  hideOption.style.fontSize = '14px';
  hideOption.addEventListener('click', () => {
    hideContextMenu();
    ipcRenderer.send('hide-pet');
  });

  const closeOption = document.createElement('div');
  closeOption.className = 'context-menu-option';
  closeOption.textContent = '关闭';
  closeOption.style.padding = '8px 15px';
  closeOption.style.cursor = 'pointer';
  closeOption.style.fontSize = '14px';
  closeOption.addEventListener('click', () => {
    ipcRenderer.send('quit-app');
  });
  
  contextMenu.appendChild(settingsOption);
  contextMenu.appendChild(notepadOption);
  contextMenu.appendChild(flyOption);
  contextMenu.appendChild(yarnOption);
  contextMenu.appendChild(followOption);
  contextMenu.appendChild(snapOption);
  contextMenu.appendChild(cornerOption);
  contextMenu.appendChild(hideOption);
  contextMenu.appendChild(closeOption);
  document.body.appendChild(contextMenu);

  // 立即（无延迟）在捕获阶段监听：右键唤出后"随即"点击屏幕任意位置都能关闭菜单。
  // 捕获阶段先于菜单项的 click 处理；点在菜单内部则交给菜单项自己处理。
  document.addEventListener('mousedown', closeMenuOnOutsideClick, true);
  document.addEventListener('contextmenu', closeMenuOnOutsideClick, true);
}

// 点击屏幕任意位置关闭右键菜单（菜单内部点击除外）
function closeMenuOnOutsideClick(e) {
  const menu = document.getElementById('context-menu');
  if (menu && menu.contains(e.target)) return; // 点在菜单项上：交给菜单项自身处理
  // 若点在小羊身上：标记这一次点击只用于关菜单，不让 click 触发跳跃
  if (menu && e.target === pet) {
    suppressClickAfterMenuClose = true;
    setTimeout(() => { suppressClickAfterMenuClose = false; }, 400);
  }
  hideContextMenu();
}

// 隐藏右键菜单
function hideContextMenu() {
  const contextMenu = document.getElementById('context-menu');
  if (contextMenu) {
    document.body.removeChild(contextMenu);
  }

  document.removeEventListener('mousedown', closeMenuOnOutsideClick, true);
  document.removeEventListener('contextmenu', closeMenuOnOutsideClick, true);
  
  setTimeout(() => {
    const petRect = pet.getBoundingClientRect();
    const isOverPet = (
      lastMousePosition.x >= petRect.left && 
      lastMousePosition.x <= petRect.right && 
      lastMousePosition.y >= petRect.top && 
      lastMousePosition.y <= petRect.bottom
    );
    
    if (!isOverPet) {
      setIgnoreMouseEvents(true, { forward: true });
    }
  }, 100);
}

// 接收来自主进程的消息
ipcRenderer.on('apply-settings', (event, settings) => {
  console.log('接收到新设置', settings);
  applySettings(settings);
  if (settings.tools) {
    currentToolsConfig = settings.tools;
    // 重新初始化悬浮菜单以更新工具类型
    initHoverMenu();
  }
});

// 应用设置
function applySettings(settings) {
  if (settings.petSize) {
    petBaseScale = settings.petSize / 100;
    // 微动作 CSS 动画以此为缩放基准，避免动画期间恢复默认尺寸
    pet.style.setProperty('--pet-scale', String(petBaseScale));
    // 飞行/跳跃/跟随都由各自的循环逐帧写 transform，这里不强行覆盖，避免打断动画
    if (currentState !== 'flying' && jumpPhase === 0 && !followMouseEnabled) {
      pet.style.transform = `scale(${petBaseScale})`;
    }
  }
  
  if (settings.menuColor && hoverMenuContainer) {
    const buttons = hoverMenuContainer.querySelectorAll('.hover-menu-button');
    buttons.forEach(button => {
      button.style.backgroundColor = settings.menuColor;
    });
  }
  
  console.log('应用设置:', settings);
}