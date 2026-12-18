const { app, BrowserWindow, ipcMain, screen, Menu, Tray, nativeImage, Notification, globalShortcut, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
// ===== 用户私有配置统一放到系统用户目录，绝不落在项目/仓库目录 =====
// 这样发布源码或打包时，凭证都不会随仓库泄露；每个用户填自己的云服务配置。
// 固定应用名，保证「源码运行」与「打包运行」的 userData 路径一致，配置不会因打包而"丢失"。
app.setName('desktop-pet');
const USER_DATA_DIR = app.getPath('userData');
const CHAT_CONFIG_FILE = path.join(USER_DATA_DIR, 'chat-config.json');
const CLOUD_CONFIG_FILE = path.join(USER_DATA_DIR, 'cloud-config.json');

// 迁移旧版本放在项目目录里的配置（仅一次，迁移后不再改动项目目录）
function migrateLegacyConfig(fileName) {
  try {
    const legacy = path.join(__dirname, fileName);
    const target = path.join(USER_DATA_DIR, fileName);
    if (!fs.existsSync(target) && fs.existsSync(legacy)) {
      fs.copyFileSync(legacy, target);
      safeLog('[config] migrated legacy ' + fileName);
    }
  } catch (e) { /* 迁移失败不影响启动 */ }
}
migrateLegacyConfig('cloud-config.json');
migrateLegacyConfig('chat-config.json');

let chatWindow = null;

// 懒加载 WorkBuddy 云服务客户端（主进程 Node 环境，SDK 走 CJS 入口）
let cloudClient = null;
let cloudTried = false;
function getCloudClient() {
  if (cloudTried) return cloudClient;
  cloudTried = true;
  try {
    if (!fs.existsSync(CLOUD_CONFIG_FILE)) return null;
    const cfg = JSON.parse(fs.readFileSync(CLOUD_CONFIG_FILE, 'utf8'));
    if (!cfg.endpoint || !cfg.publishableKey) return null;
    // 动态加载，避免某些环境 SDK 缺失时影响桌宠主流程
    const { createWorkBuddyCloud, createMemoryStorage } = require('@tencent-ai/workbuddy-cloud-sdk');
    cloudClient = createWorkBuddyCloud({
      endpoint: cfg.endpoint,
      oauthRelayBaseUrl: cfg.oauthRelayBaseUrl,
      publishableKey: cfg.publishableKey,
      storage: createMemoryStorage()
    });
    safeLog('[cloud] WorkBuddy cloud client initialized');
  } catch (e) {
    safeLog('[cloud] init failed: ' + (e && e.message ? e.message : String(e)));
    cloudClient = null;
  }
  return cloudClient;
}
// 跨平台临时日志路径（Windows 下 /tmp 不存在，必须用 os.tmpdir()）
const TRAY_LOG = path.join(os.tmpdir(), 'deskpet-tray.log');
function safeLog(line) {
  try { fs.appendFileSync(TRAY_LOG, line + '\n'); } catch (e) { /* 日志失败不影响主流程 */ }
}
// 当前设置
// 引入 child_process 模块 
const { exec, execFile } = require('child_process');
// 本地状态接收服务（L2）用 Node 内置 http 模块
const http = require('http');

// 默认设置
const defaultSettings = {
  startup: true,
  topmost: true,
  sounds: true,
  petSize: 100,
  petStyle: 'default',
  menuColor: '#4a90e2',
  randomMovement: true,
  autoActions: true,
  actionFrequency: 'medium',
  // 工具设置
  tools: {
    position1: 'calc',
    position2: 'screenshot',
    position3: 'clock',
    position4: 'help'
  }
};

// 当前设置
let currentSettings = { ...defaultSettings };

let mainWindow;

// 确保应用启动时就禁用菜单栏
app.on('ready', () => {
  Menu.setApplicationMenu(null);
});

// 是否为"隐形预热"模式（开机后台预热，WorkBuddy 会话时再显示）
const HIDDEN_START = process.argv.includes('--hidden');

// 托盘图标引用（防止被 GC 回收）
let tray = null;

function createWindow() {
  // 获取完整屏幕尺寸（bounds 包含菜单栏/状态栏区域，确保窗口真正铺满屏幕）
  const primaryDisplay = screen.getPrimaryDisplay();
  const { x, y, width, height } = primaryDisplay.bounds;

  mainWindow = new BrowserWindow({
    x: x,
    y: y,
    width: width,
    height: height,
    transparent: true,
    frame: false,
    skipTaskbar: true,
    show: !HIDDEN_START,
    visibleOnAllWorkspaces: true,
    fullscreenable: false,
    type: process.platform === 'darwin' ? 'panel' : undefined,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      enableRemoteModule: true
    }
  });
  
  // 启用开发者工具，便于调试
  if (process.env.NODE_ENV === 'development') {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  mainWindow.loadFile('index.html');
  mainWindow.setAlwaysOnTop(true, 'screen-saver', 1);
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  
  // 设置窗口为点击穿透
  mainWindow.setIgnoreMouseEvents(true, { forward: true });
  
  // 在生产环境下隐藏开发者工具
  // mainWindow.webContents.openDevTools();
}

// ===== 小羊助理对话窗口（双击小羊弹出 / 划词快捷键触发）=====
// selectionText：划词抓取到的文字，非空时在窗口加载完成后作为划词上下文注入
function createChatWindow(selectionText) {
  // selectionText 为 undefined 表示普通打开（双击小羊）；字符串（含空串）表示划词触发
  const fromSelection = typeof selectionText === 'string';
  if (chatWindow && !chatWindow.isDestroyed()) {
    if (fromSelection) chatWindow.webContents.send('chat-selection', selectionText);
    chatWindow.show();
    chatWindow.focus();
    return;
  }
  chatWindow = new BrowserWindow({
    width: 420,
    height: 560,
    minWidth: 340,
    minHeight: 400,
    title: '小羊助理',
    frame: false,
    transparent: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    backgroundColor: '#f4f6fb',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });
  // 划词场景：等页面脚本就绪后再注入，避免 IPC 早于监听器注册
  if (fromSelection) {
    chatWindow.webContents.once('did-finish-load', () => {
      if (chatWindow && !chatWindow.isDestroyed()) chatWindow.webContents.send('chat-selection', selectionText);
    });
  }
  chatWindow.loadFile('chat.html');
  // 主窗口用 screen-saver 级别 + relativeLevel 1；对话窗口用同级 + 2，确保盖在主窗口之上
  chatWindow.setAlwaysOnTop(true, 'screen-saver', 2);
  chatWindow.on('closed', () => { chatWindow = null; });
}

// 读取 / 保存对话配置
function readChatConfig() {
  try {
    if (fs.existsSync(CHAT_CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(CHAT_CONFIG_FILE, 'utf8'));
    }
  } catch (e) { /* 配置损坏则视为未配置 */ }
  return null;
}
function writeChatConfig(cfg) {
  fs.writeFileSync(CHAT_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}

// 网页技能模块（搜索 + 抓取），运行在主进程
const { webSearch, webFetch } = require('./web-tools');

// 小羊助理 system 提示（每条请求都必须以 system 开头）
const PET_SYSTEM_PROMPT = '你是"小羊助理"，一只可爱小绵羊的 AI 搭档。回答简洁友好、口语化，中文回复。' +
  '你拥有联网检索能力：可以调用 web_search 搜索网页、web_fetch 打开并爬取网页内容。' +
  '判断规则（必须遵守）：只要用户提到"新闻/最新/今天/现在/近期/价格/天气/股价/赛事/攻略/某个网址"，' +
  '或要求查资料、核实事实、找出处、找下载，就必须先调用工具查证，禁止凭记忆直接回答，' +
  '因为你的知识可能过时。正常闲聊、问候、讲笑话等不涉及事实查询的问题才可以直接回答。' +
  '调用工具后，基于返回的真实内容作答，并附上来源链接。';
// 工具调用稳定性：auto 模型有时忽略 tool_choice 直接编造，改用明确支持工具调用的免费模型
const PET_MODEL = 'hy4flash-free';

// 工具定义（严格 JSON Schema，模型只能按此结构返回参数）
const PET_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: '搜索互联网网页，返回相关网页的标题、链接和摘要。适合查询实时信息、新闻、资料、事实核实。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '搜索关键词' } },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: '打开并爬取指定网页链接，返回网页标题、正文文字和页面内链接。用于读取搜索结果里的网页或用户给出的网址。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: '要访问的完整网址，以 http:// 或 https:// 开头' } },
        required: ['url']
      }
    }
  }
];

// 执行本地工具，返回给模型的结果文本
async function runTool(name, args) {
  try {
    if (name === 'web_search') return await webSearch(args && args.query);
    if (name === 'web_fetch') return await webFetch(args && args.url);
    return '未知工具：' + name;
  } catch (err) {
    return '工具执行出错：' + (err && err.message ? err.message : String(err));
  }
}

// 流式片段累积成完整响应：content 文本 + tool_calls（按 index 合并片段）
function collectChunk(acc, chunk) {
  const delta = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
  if (!delta) return;
  if (delta.content) acc.content += delta.content;
  if (delta.tool_calls) {
    for (const tc of delta.tool_calls) {
      const idx = tc.index == null ? 0 : tc.index;
      if (!acc.toolMap[idx]) acc.toolMap[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } };
      const slot = acc.toolMap[idx];
      if (tc.id) slot.id = tc.id;
      if (tc.type) slot.type = tc.type;
      if (tc.function && tc.function.name) slot.function.name += tc.function.name;
      if (tc.function && tc.function.arguments) slot.function.arguments += tc.function.arguments;
    }
  }
}

// 把最终答复按小段推给对话窗口，保留打字效果
function streamTextToChat(text, event) {
  const full = text || '';
  if (!full) { event.sender.send('chat-done', ''); return; }
  const size = 12;
  let i = 0;
  const timer = setInterval(() => {
    if (!event.sender || event.sender.isDestroyed()) { clearInterval(timer); return; }
    if (i >= full.length) {
      clearInterval(timer);
      event.sender.send('chat-done', full);
      return;
    }
    event.sender.send('chat-stream', full.slice(i, i + size));
    i += size;
  }, 16);
}

// 向对话窗口报告正在执行哪个工具
function notifyTool(event, name) {
  if (event.sender && !event.sender.isDestroyed()) {
    event.sender.send('chat-tool', { name });
  }
}

// 调用 WorkBuddy 云服务一轮，收集完整响应（含工具调用）；withTools=false 用于总结收尾轮
async function collectCloudRound(messages, round, withTools = true) {
  const acc = { content: '', toolMap: {} };
  const req = {
    model: PET_MODEL,
    messages,
    stream: true,
    // 每轮用唯一 id，避免服务端对话记忆与本地 messages 重复累积
    conversationId: 'deskpet-lamb-assistant-' + Date.now() + '-' + round
  };
  if (withTools) { req.tools = PET_TOOLS; req.tool_choice = 'auto'; }
  const stream = getCloudClient().llm.chat.completions.create(req);
  for await (const chunk of stream) collectChunk(acc, chunk);
  return { content: acc.content, toolCalls: Object.keys(acc.toolMap).sort().map((k) => acc.toolMap[k]) };
}

// 调用备用 OpenAI 兼容接口一轮，收集完整响应（含工具调用）；withTools=false 用于总结收尾轮
async function collectFallbackRound(messages, cfg, withTools = true) {
  const base = cfg.baseURL.replace(/\/+$/, '');
  const url = base.endsWith('/chat/completions') ? base : (base + '/chat/completions');
  const bodyObj = { model: cfg.model, messages, stream: true };
  if (withTools) { bodyObj.tools = PET_TOOLS; bodyObj.tool_choice = 'auto'; }
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.apiKey },
    body: JSON.stringify(bodyObj)
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error('接口返回 ' + res.status + '：' + txt.slice(0, 300));
  }
  const acc = { content: '', toolMap: {} };
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const data = t.slice(5).trim();
      if (data === '[DONE]') continue;
      try { collectChunk(acc, JSON.parse(data)); } catch (e) { /* 忽略非 JSON 帧 */ }
    }
  }
  return { content: acc.content, toolCalls: Object.keys(acc.toolMap).sort().map((k) => acc.toolMap[k]) };
}

// 把一轮工具调用归一化成签名，用于识别"反复用同一个参数调用同一工具"的绕圈行为
function toolCallsSignature(calls) {
  return (calls || []).map((tc) => {
    const name = tc.function && tc.function.name ? tc.function.name : '';
    let args = {};
    try { args = JSON.parse(tc.function && tc.function.arguments ? tc.function.arguments : '{}'); } catch (e) { /* 参数异常按空处理 */ }
    const argStr = Object.keys(args).sort()
      .map((k) => k + '=' + String(args[k]).trim().toLowerCase().replace(/\/+$/, ''))
      .join(',');
    return name + '(' + argStr + ')';
  }).sort().join('|');
}

// 停止工具循环后：让模型基于已查到的信息总结作答，不再给工具；失败则直接拼已抓取结果兜底
async function finishWithSummary(reason, conversation, event, cloud, cfg) {
  safeLog('[tool] stop by ' + reason + ', summarizing with ' + conversation.length + ' messages');
  const summaryMsgs = conversation.concat([{
    role: 'user',
    content: '请不要再调用任何工具。基于上面已经查到的所有信息，直接给出最终的中文回答，尽量附上来源链接；如果信息不足，就如实说明已有的发现。'
  }]);
  try {
    const resp = cloud
      ? await collectCloudRound(summaryMsgs, 'summary-' + Date.now(), false)
      : await collectFallbackRound(summaryMsgs, cfg, false);
    if (resp && resp.content && resp.content.trim()) {
      streamTextToChat(resp.content, event);
      return;
    }
  } catch (err) {
    safeLog('[summary] failed: ' + (err && err.message ? err.message : String(err)));
  }
  // 兜底：把已经抓到的工具结果拼成文本直接展示
  const toolResults = conversation.filter((m) => m.role === 'tool').map((m) => m.content);
  const text = toolResults.length
    ? '（我先把查到的信息整理给你，可能不够完整）\n\n' + toolResults.join('\n\n').slice(0, 1200)
    : '（这次没查到有效信息，换个说法再问我试试。）';
  streamTextToChat(text, event);
}

// 主入口：模型 ↔ 工具 循环，直到模型不再调用工具、检测到绕圈或达到轮数上限
async function callLLM(event, messages) {
  const cloud = getCloudClient();
  const cfg = cloud ? null : readChatConfig();
  if (!cloud && (!cfg || !cfg.apiKey || !cfg.baseURL || !cfg.model)) {
    event.sender.send('chat-error', { message: '云服务暂不可用，且未配置备用接口。请点右上角 ⚙ 填入接口地址、API Key 和模型名称。' });
    return;
  }

  const conversation = [{ role: 'system', content: PET_SYSTEM_PROMPT }, ...messages];
  const MAX_ROUNDS = 12;
  let lastSignature = '';
  let repeatCount = 0;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let resp;
    try {
      resp = cloud
        ? await collectCloudRound(conversation, round)
        : await collectFallbackRound(conversation, cfg);
    } catch (err) {
      if (cloud) {
        const code = err && err.error && err.error.code;
        safeLog('[cloud] llm call failed: ' + code + ' / ' + (err && err.message ? err.message : String(err)));
        if (code === 'quota_exceeded' || code === 'quota_rate_limited') {
          event.sender.send('chat-error', { message: 'WorkBuddy 积分额度不足或请求过于频繁，请稍后再试。' });
          return;
        }
      }
      event.sender.send('chat-error', { message: '调用失败：' + (err && err.message ? err.message : String(err)) });
      return;
    }

    if (resp.toolCalls && resp.toolCalls.length) {
      conversation.push({ role: 'assistant', content: resp.content || null, tool_calls: resp.toolCalls });
      for (const tc of resp.toolCalls) {
        const name = tc.function && tc.function.name ? tc.function.name : '';
        let args = {};
        try { args = JSON.parse(tc.function && tc.function.arguments ? tc.function.arguments : '{}'); } catch (e) { /* 参数异常留空由工具兜底 */ }
        notifyTool(event, name);
        const result = await runTool(name, args);
        safeLog('[tool] ' + name + ' -> ' + String(result).slice(0, 200).replace(/\n/g, ' '));
        conversation.push({ role: 'tool', tool_call_id: tc.id, content: String(result) });
      }
      // 连续两轮用完全相同的工具+参数调用，判定为绕圈，立即总结收尾
      const sig = toolCallsSignature(resp.toolCalls);
      if (sig && sig === lastSignature) {
        repeatCount++;
        if (repeatCount >= 1) { await finishWithSummary('重复调用', conversation, event, cloud, cfg); return; }
      } else {
        repeatCount = 0;
        lastSignature = sig;
      }
      continue;
    }

    streamTextToChat(resp.content, event);
    return;
  }
  await finishWithSummary('轮数上限', conversation, event, cloud, cfg);
}

// 创建系统托盘（隐藏后的大门口：点击显示/隐藏，右键退出）
function createTray() {
  if (tray) return;
  try {
    // 托盘图标用专门的"角色头部特写"圆形图（22px 也清晰可辨），不用 pet-normal.png（全身图缩到 18-22px 看不清）
    const iconPath = path.join(__dirname, 'assets', 'tray-icon.png');
    let icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) {
      // 兜底：tray-icon.png 不存在时退回 pet-normal.png
      icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'pet-normal.png'));
    }
    icon = icon.resize({ width: 22, height: 22 });

    tray = new Tray(icon);
    tray.setToolTip('WorkBuddy 桌宠 ✨（点击显示/隐藏）');
    // 菜单栏文字兜底：macOS 对带透明通道的托盘 PNG 经常不渲染（当模板图处理），
    // 用 emoji 标题保证菜单栏一定有可见图标，点一下同样能切换显隐
    tray.setTitle('✨');

    // 单击托盘：切换显示/隐藏
    tray.on('click', () => {
      togglePetWindow();
    });

    tray.setContextMenu(Menu.buildFromTemplate([
      {
        label: '显示 / 隐藏桌宠',
        click: () => togglePetWindow()
      },
      {
        label: '划词即问（选中文字按 Ctrl+Alt+E）',
        click: () => askWithSelection()
      },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          if (httpServer) httpServer.close();
          app.quit();
        }
      }
    ]));
    console.log('[pet] 托盘图标已创建（22x22 角色头像）');
    safeLog('OK 托盘图标已创建 ' + new Date().toISOString());
  } catch (err) {
    // 托盘创建失败（如受限环境）不影响桌宠本体运行
    console.warn('[pet] 托盘创建失败:', err.message);
    safeLog('FAIL 托盘创建失败: ' + err.message + ' ' + new Date().toISOString());
  }
}

// ===== 划词即问：抓取用户在任意应用里选中的文字 =====
// Electron 无法直接跨应用读选区，业界通用做法：快照剪贴板 → 模拟 Ctrl+C → 读剪贴板 → 还原剪贴板。
function snapshotClipboard() {
  const snap = { text: null, html: null, rtf: null, image: null };
  try { snap.text = clipboard.readText(); } catch (e) { /* 忽略 */ }
  try { snap.html = clipboard.readHTML(); } catch (e) { /* 忽略 */ }
  try { snap.rtf = clipboard.readRTF(); } catch (e) { /* 忽略 */ }
  try {
    const img = clipboard.readImage();
    if (img && !img.isEmpty()) snap.image = img;
  } catch (e) { /* 忽略 */ }
  return snap;
}

function restoreClipboard(snap) {
  try {
    clipboard.clear();
    // 按信息量优先级还原：能还原富文本就还原，其次纯文本，最后图片
    if (snap.html) clipboard.writeHTML(snap.html);
    else if (snap.rtf) clipboard.writeRTF(snap.rtf);
    else if (snap.text) clipboard.writeText(snap.text);
    else if (snap.image && !snap.image.isEmpty()) clipboard.writeImage(snap.image);
  } catch (e) { /* 还原失败不影响主流程 */ }
}

// 用 PowerShell 调 Win32 keybd_event 向当前前台窗口发 Ctrl+C，无需任何第三方依赖
// 用 EncodedCommand 传递，彻底规避 Windows 参数引号剥离问题
function sendCopyKeystroke() {
  return new Promise((resolve) => {
    const ps = [
      "Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern void keybd_event(byte vk, byte scan, uint flags, System.UIntPtr extra);' -Name Key -Namespace WbPet",
      "Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern short GetAsyncKeyState(int vKey);' -Name KeyState -Namespace WbPet",
      // 关键：全局热键回调时用户往往仍按着 Ctrl+Shift/Alt，此时直接发 Ctrl+C 会变成
      // Ctrl+Shift+C（复制格式）或 Ctrl+Alt+C，根本不会把文本放进剪贴板。
      // 先轮询等所有修饰键松开（最多 1.5 秒），再发送干净的 Ctrl+C。
      "$deadline = (Get-Date).AddMilliseconds(1500)",
      "while ((Get-Date) -lt $deadline) { $held = $false; foreach ($vk in @(0x10,0x11,0x12)) { if (([WbPet.KeyState]::GetAsyncKeyState($vk) -band 0x8000) -ne 0) { $held = $true; break } }; if (-not $held) { break }; Start-Sleep -Milliseconds 20 }",
      "Start-Sleep -Milliseconds 80",
      "[WbPet.Key]::keybd_event(0x11,0,0,[UIntPtr]::Zero)",
      "[WbPet.Key]::keybd_event(0x43,0,0,[UIntPtr]::Zero)",
      "[WbPet.Key]::keybd_event(0x43,0,2,[UIntPtr]::Zero)",
      "[WbPet.Key]::keybd_event(0x11,0,2,[UIntPtr]::Zero)",
      "Start-Sleep -Milliseconds 300"
    ].join('; ');
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: 6000 }, (err) => resolve(!err));
    } catch (e) {
      resolve(false);
    }
  });
}

let grabbingSelection = false;
async function askWithSelection() {
  if (grabbingSelection) return;
  grabbingSelection = true;
  const snap = snapshotClipboard();
  let text = '';
  let attempts = 0;
  try {
    // PowerShell 首次冷启动、前台窗口切换都会让第一次抓取落空，
    // 这里最多重试 3 次，抓到非空文本就立即停止。
    for (let i = 0; i < 3 && !text; i++) {
      attempts = i + 1;
      try {
        clipboard.clear();
        const ok = await sendCopyKeystroke();
        if (ok) text = (clipboard.readText() || '').trim();
      } catch (e) {
        safeLog('[selection] attempt ' + attempts + ' failed: ' + (e && e.message ? e.message : String(e)));
      }
      if (!text) await new Promise(r => setTimeout(r, 150));
    }
  } catch (e) {
    safeLog('[selection] grab failed: ' + (e && e.message ? e.message : String(e)));
  } finally {
    restoreClipboard(snap);
    grabbingSelection = false;
  }
  if (text.length > 6000) text = text.slice(0, 6000) + '\n…（内容过长，已截断）';
  safeLog('[selection] captured ' + text.length + ' chars in ' + attempts + ' attempt(s) @ ' + new Date().toISOString());
  // 即使没抓到也打开助理窗口，空串由前端给出"没检测到选区"的提示
  createChatWindow(text);
}

// 全局快捷键：Cmd+Shift+P 切换桌宠显示/隐藏（不依赖菜单栏图标，教学场景最直观）
function registerGlobalShortcut() {
  try {
    const ret = globalShortcut.register('CommandOrControl+Shift+P', () => {
      togglePetWindow();
    });
    if (ret) {
      console.log('[pet] 全局快捷键已注册：Cmd/Ctrl+Shift+P 切换显示/隐藏');
      safeLog('OK 全局快捷键 CommandOrControl+Shift+P 已注册 ' + new Date().toISOString());
    } else {
      console.warn('[pet] 全局快捷键注册失败（可能与其他应用冲突）');
      safeLog('WARN 全局快捷键注册失败 ' + new Date().toISOString());
    }
    // 划词即问：改用 Ctrl+Alt+E
    // Ctrl+Shift+Q 会触发 Win11 输入法的 Ctrl+Shift 语言切换；Ctrl+Alt+Q / Alt+Q 已被本机占用。
    // Ctrl+Alt+E 实测可注册，且 Ctrl+Alt 不会触发输入法切换。
    const selRet = globalShortcut.register('CommandOrControl+Alt+E', () => {
      askWithSelection();
    });
    if (selRet) {
      console.log('[pet] 划词即问快捷键已注册：Cmd/Ctrl+Alt+E');
      safeLog('OK 划词即问 CommandOrControl+Alt+E 已注册 ' + new Date().toISOString());
    } else {
      console.warn('[pet] 划词即问快捷键注册失败（可能与其他应用冲突）');
      safeLog('WARN 划词即问 CommandOrControl+Alt+E 注册失败 ' + new Date().toISOString());
    }
    // 旧键保留为兼容：系统没占用时依旧可用
    const legacyRet = globalShortcut.register('CommandOrControl+Shift+Q', () => {
      askWithSelection();
    });
    safeLog((legacyRet ? 'OK' : 'WARN') + ' 兼容快捷键 CommandOrControl+Shift+Q ' + (legacyRet ? '已注册' : '被占用') + ' ' + new Date().toISOString());
  } catch (err) {
    console.warn('[pet] 全局快捷键异常:', err.message);
    safeLog('FAIL 全局快捷键异常: ' + err.message);
  }
}

// 应用退出时注销快捷键
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

// 切换桌宠窗口显示/隐藏（进程保活，只收放窗口）
function togglePetWindow() {
  if (!mainWindow) return;
  if (mainWindow.isVisible()) {
    mainWindow.hide();
    notifyHidden();
  } else {
    showPetAndReset();
  }
}

// 显示桌宠并通知渲染层归位右下角（重新拉起/隐藏恢复统一走这里）
function showPetAndReset() {
  if (!mainWindow) return;
  mainWindow.show();
  mainWindow.setIgnoreMouseEvents(true, { forward: true });
  try {
    mainWindow.webContents.send('pet-shown');
  } catch (e) { /* 通知失败不影响显示 */ }
}

// 隐藏时不弹任何提醒（按用户要求：静默隐藏，可通过托盘/快捷键唤回）
function notifyHidden() {
  // 故意留空：隐藏桌宠不再弹系统通知或弹窗
}

app.whenReady().then(() => {
  createWindow();
  
  // 初始化 IPC 监听器
  initIPCListeners();
  
  // 加载设置
  currentSettings = loadSettings();

  // 创建系统托盘（隐藏后可通过托盘唤回）
  createTray();

  // 注册全局快捷键 Cmd/Ctrl+Shift+P 切换显示/隐藏（不依赖菜单栏图标）
  registerGlobalShortcut();

  // 启动本地状态接收服务（L2: 感知 WorkBuddy 工作状态）
  startHttpTrigger();

  // 跟随 WorkBuddy 窗口默认关闭（跨平台教学用"屏幕右下角常驻"，renderer 端实现）

  // 全局鼠标位置广播：覆盖整个屏幕，不受窗口点击穿透/焦点影响
  startCursorBroadcast();
});

// 全屏鼠标坐标轮询，推送给渲染层（供"跟随鼠标"使用）
let cursorTimer = null;
function startCursorBroadcast() {
  if (cursorTimer) return;
  cursorTimer = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
    try {
      const p = screen.getCursorScreenPoint();
      const b = mainWindow.getContentBounds();
      mainWindow.webContents.send('global-cursor', {
        x: p.x - b.x,
        y: p.y - b.y
      });
    } catch (e) { /* 忽略瞬时异常 */ }
  }, 16);
}

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  } else if (mainWindow && !mainWindow.isVisible()) {
    // 点 Dock 栏图标也能唤回隐藏的桌宠
    showPetAndReset();
  }
});

// ========== L2 本地状态接收服务 ==========
// 让桌宠感知 WorkBuddy/CodeBuddy 工作状态（通过 hooks 事件驱动）
// POST http://127.0.0.1:18920/state  Body: {"state":"idle|thinking|working|happy|sleeping|attention|failed"}
// POST http://127.0.0.1:18920/happy  （向后兼容，等价于 state=happy）
let httpServer = null;

// 合法状态白名单，防止注入非预期状态
const VALID_STATES = new Set(['idle', 'thinking', 'working', 'happy', 'sleeping', 'attention', 'failed', 'flying']);

function sendStateToRenderer(state, text) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!VALID_STATES.has(state)) return;
  mainWindow.webContents.send('trigger-state', state);
  // 任务文字气泡：hooks 传来的用户消息/工具名（可选，独立事件，不影响状态切换）
  if (text && typeof text === 'string' && text.trim()) {
    mainWindow.webContents.send('trigger-text', text.trim().slice(0, 200));
  }
}

// ========== 跟随 WorkBuddy 窗口（高级模式，Windows 免权限 / macOS 需授权） ==========
// 默认不启用：跨平台教学主方案是"屏幕右下角常驻"（renderer 端实现，零权限）。
// 开启跟随后才轮询 WorkBuddy 窗口位置（osascript 读窗口需 macOS 辅助功能权限）。
let snapTimer = null;
const SNAP_INTERVAL = 2000; // 轮询间隔 ms

// 读取 WorkBuddy 主窗口位置和尺寸
function getWorkBuddyBounds(callback) {
  if (process.platform !== 'darwin') { callback(null); return; }
  exec(
    'osascript -e \'tell application "System Events" to tell process "WorkBuddy" to get {position, size} of front window\'',
    (err, stdout) => {
      if (err || !stdout) { callback(null); return; }
      // 输出格式如 "100, 50, 1200, 800"（x, y, w, h）
      const parts = stdout.trim().split(/[,\s]+/).map(Number);
      if (parts.length >= 4 && parts.every((n) => !isNaN(n))) {
        callback({ x: parts[0], y: parts[1], width: parts[2], height: parts[3] });
      } else {
        callback(null);
      }
    }
  );
}

// 轮询一次：把 WorkBuddy 窗口边界推给渲染进程定位宠物
function snapTick() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  getWorkBuddyBounds((bounds) => {
    if (bounds) {
      mainWindow.webContents.send('snap-position', bounds);
    }
  });
}

// 开启/关闭吸附轮询（渲染进程菜单开关控制）
ipcMain.on('set-snap', (event, enabled) => {
  if (enabled) {
    if (!snapTimer) {
      snapTimer = setInterval(snapTick, SNAP_INTERVAL);
      snapTick(); // 立即吸一次
    }
  } else if (snapTimer) {
    clearInterval(snapTimer);
    snapTimer = null;
  }
});

function startSnapping() {
  if (!snapTimer) {
    snapTimer = setInterval(snapTick, SNAP_INTERVAL);
    snapTick();
  }
}

function startHttpTrigger() {
  if (httpServer) return;
  httpServer = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }

    // /state 路由：通用状态触发（支持可选 text 字段 → 任务文字气泡）
    // POST /state  Body: {"state":"idle|thinking|working|happy|sleeping|attention|failed","text":"用户消息/工具名(可选)"}
    if (req.url === '/state') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const state = payload.state;
          if (!state || !VALID_STATES.has(state)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'error', message: `invalid state: ${state}. valid: ${[...VALID_STATES].join(',')}` }));
            return;
          }
          sendStateToRenderer(state, payload.text);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok', state }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'error', message: 'invalid json' }));
        }
      });
      return;
    }

    // /happy 路由：向后兼容
    if (req.url === '/happy') {
      sendStateToRenderer('happy');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', state: 'happy' }));
      return;
    }

    // /show 路由：显示桌宠窗口（进程保活，只放窗口）+ 归位右下角
    if (req.url === '/show') {
      if (mainWindow && !mainWindow.isDestroyed()) {
        showPetAndReset();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', action: 'show' }));
      return;
    }

    // /hide 路由：隐藏桌宠窗口（进程保活，只收窗口）
    if (req.url === '/hide') {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.hide();
        notifyHidden();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', action: 'hide' }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  httpServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.warn('[pet] 端口 18920 已被占用（可能上一个桌宠进程还在），桌宠继续运行，但 L2 状态感知可能未激活。');
      console.warn('[pet] 如需恢复状态感知，请杀掉占用进程：kill -9 $(lsof -ti:18920)');
    } else {
      console.error('[pet] HTTP trigger 启动失败:', err.message);
    }
    // 不抛未捕获异常，避免弹窗崩溃；把 httpServer 置空，允许下次重试
    httpServer = null;
  });

  httpServer.listen(18920, '127.0.0.1', () => {
    console.log('[pet] HTTP trigger listening on http://127.0.0.1:18920');
    console.log('[pet]   POST /state  {"state":"idle|thinking|working|happy|sleeping|attention|failed"}');
  });
}

app.on('window-all-closed', () => {
  if (httpServer) httpServer.close();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

function initIPCListeners() {
  // 监听获取设置请求 (同步)
  ipcMain.on('get-settings', (event) => {
    try {
      // 返回当前设置
      event.returnValue = currentSettings || loadSettings();
    } catch (error) {
      console.error('获取设置失败:', error);
      event.returnValue = defaultSettings;
    }
  });

  // 监听工具重载请求
  ipcMain.on('reload-tools', () => {
    if(mainWindow) {
      mainWindow.webContents.send('apply-settings', currentSettings);
      console.log('已发送工具重载请求到渲染进程');
    }
  });
  // ===== 小羊助理对话窗口 IPC =====
  ipcMain.on('open-chat-window', () => { createChatWindow(); });
  ipcMain.on('chat-close', () => {
    if (chatWindow && !chatWindow.isDestroyed()) chatWindow.close();
  });
  ipcMain.handle('chat-get-config', () => { return readChatConfig() || {}; });
  ipcMain.handle('chat-save-config', (event, cfg) => {
    writeChatConfig(cfg);
    return { ok: true };
  });
  // ===== 用户自接入云服务：读取 / 保存 / 检测自己的 publicConfig =====
  ipcMain.handle('cloud-get-config', () => {
    try {
      if (!fs.existsSync(CLOUD_CONFIG_FILE)) return null;
      const cfg = JSON.parse(fs.readFileSync(CLOUD_CONFIG_FILE, 'utf8'));
      // 只回传前端需要的字段，且去掉首尾空白
      return {
        endpoint: cfg.endpoint || '',
        oauthRelayBaseUrl: cfg.oauthRelayBaseUrl || '',
        publishableKey: cfg.publishableKey || ''
      };
    } catch (e) { return null; }
  });
  ipcMain.handle('cloud-save-config', (event, cfg) => {
    try {
      const clean = {
        endpoint: String(cfg.endpoint || '').trim(),
        oauthRelayBaseUrl: String(cfg.oauthRelayBaseUrl || '').trim(),
        publishableKey: String(cfg.publishableKey || '').trim()
      };
      if (!clean.endpoint || !clean.publishableKey) {
        return { ok: false, message: 'endpoint 和 publishableKey 不能为空' };
      }
      fs.writeFileSync(CLOUD_CONFIG_FILE, JSON.stringify(clean, null, 2), 'utf8');
      // 重置客户端缓存，让新配置立即生效
      cloudTried = false;
      cloudClient = null;
      safeLog('[cloud] config saved, client cache reset ' + new Date().toISOString());
      return { ok: true };
    } catch (e) {
      return { ok: false, message: (e && e.message) || String(e) };
    }
  });
  // 检查云服务是否已配置（用于首启引导）
  ipcMain.handle('cloud-is-configured', () => {
    try {
      if (!fs.existsSync(CLOUD_CONFIG_FILE)) return false;
      const cfg = JSON.parse(fs.readFileSync(CLOUD_CONFIG_FILE, 'utf8'));
      return !!(cfg.endpoint && cfg.publishableKey);
    } catch (e) { return false; }
  });
  ipcMain.on('chat-send', (event, messages) => { callLLM(event, messages); });

  // 监听忽略鼠标事件的请求
  ipcMain.on('set-ignore-mouse-events', (event, ignore, options) => {
    mainWindow.setIgnoreMouseEvents(ignore, options);
  });

  // 飞行模式：窗口聚焦（让 renderer 能收到键盘事件，"按任意键降落"）
  ipcMain.on('fly-focus', () => {
    if (!mainWindow) return;
    // 先取消点击穿透，保证键盘事件到达本窗口
    mainWindow.setIgnoreMouseEvents(false);
    mainWindow.focus();
  });

  // 监听打开系统应用的请求
  ipcMain.on('open-system-app', (event, appName) => {
    if (process.platform === 'win32') {
      exec(`start ${appName}`, (error) => {
        if (error) {
          console.error(`启动应用错误: ${error}`);
        }
      });
    } else if (process.platform === 'darwin') {
      exec(`open -a "${appName}"`, (error) => {
        if (error) {
          console.error(`启动应用错误: ${error}`);
        }
      });
    } else if (process.platform === 'linux') {
      exec(appName, (error) => {
        if (error) {
          console.error(`启动应用错误: ${error}`);
        }
      });
    }
  });

  // 监听唤起 WorkBuddy 的请求（L1 伴随联动：点击桌宠唤起主应用）
  ipcMain.on('open-workbuddy', () => {
    const platform = process.platform;
    if (platform === 'darwin') {
      // macOS: AppleScript 激活并聚焦 WorkBuddy（已运行则聚焦，未运行则启动）
      exec('osascript -e \'tell application "WorkBuddy" to activate\'', (error) => {
        if (error) {
          console.error(`唤起 WorkBuddy 错误: ${error}`);
          exec('open -a "WorkBuddy"');
        }
      });
    } else if (platform === 'win32') {
      // Windows: 通过 start 命令唤起已安装的应用
      exec('start "" "WorkBuddy"', { shell: true }, (error) => {
        if (error) console.error(`唤起 WorkBuddy 错误: ${error}`);
      });
    } else if (platform === 'linux') {
      // Linux: 尝试启动命令，失败则用 AppImage
      exec('workbuddy', (error) => {
        if (error) {
          console.error(`唤起 WorkBuddy 错误: ${error}`);
          exec('xdg-open "WorkBuddy.AppImage"');
        }
      });
    }
  });

  // 监听隐藏桌宠的请求（右键菜单"隐藏"，进程保活）
  ipcMain.on('hide-pet', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.hide();
      notifyHidden();
    }
  });

  // 监听系统截图请求
  ipcMain.on('take-system-screenshot', (event) => {
    if (process.platform === 'darwin') {
      // macOS 截图快捷键 Cmd+Shift+4
      exec('screencapture -i ~/Desktop/screenshot.png', (error) => {
        if (error) {
          console.error(`截图错误: ${error}`);
        }
      });
    }
    // 对于其他平台，已在 renderer.js 中处理
  });

  // 存储设置窗口的引用
  let settingsWindow = null;

  // 监听打开设置窗口的请求
  ipcMain.on('open-settings', () => {
    // 如果设置窗口已经存在，则聚焦到该窗口
    if (settingsWindow) {
      settingsWindow.focus();
      return;
    }
    
    settingsWindow = new BrowserWindow({
      width: 800,
      height: 600,
      title: '桌面宠物设置',
      frame: false,
      resizable: true,
      minimizable: true,
      maximizable: false,
      parent: mainWindow,
      modal: false,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false, // 注意这里设置为false
        enableRemoteModule: true // 如果需要使用remote模块
      }
    });
    
    // 加载设置页面
    settingsWindow.loadFile('settings.html');
    
    // 处理窗口关闭事件
    settingsWindow.on('closed', () => {
      settingsWindow = null;
    });
  });

  // 窗口控制
  ipcMain.on('window-control', (event, command) => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return;

    if (command === 'minimize') {
      win.minimize();
    } else if (command === 'close') {
      win.close();
    }
  });

  // 监听退出应用请求
  ipcMain.on('quit-app', () => {
    app.quit();
  });

  // 监听保存设置请求
  ipcMain.on('save-settings', (event, settings) => {
    try {
      // 更新当前设置
      currentSettings = { ...settings };
      
      // 保存到文件
      const settingsPath = path.join(__dirname, 'settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
      
      // 应用设置
      applySettings(settings);
      
      // 通知设置窗口保存成功
      if (settingsWindow) {
        settingsWindow.webContents.send('settings-saved', true);
      }
    } catch (error) {
      console.error('保存设置失败:', error);
      
      // 通知设置窗口保存失败
      if (settingsWindow) {
        settingsWindow.webContents.send('settings-saved', false);
      }
    }
  });
}

// 加载设置
function loadSettings() {
  try {
    const settingsPath = path.join(__dirname, 'settings.json');
    
    // 检查文件是否存在
    if (fs.existsSync(settingsPath)) {
      const data = fs.readFileSync(settingsPath, 'utf8');
      const settings = JSON.parse(data);
      
      // 更新当前设置
      currentSettings = { ...settings };
      
      // 应用设置
      applySettings(settings);
    } else {
      // 如果文件不存在，创建并保存默认设置
      fs.writeFileSync(settingsPath, JSON.stringify(defaultSettings, null, 2), 'utf8');
    }
  } catch (error) {
    console.error('加载设置失败:', error);
  }
  
  return currentSettings;
}

// 同步开机自启到系统登录项（Windows 注册表 Run / macOS launchd / Linux autostart）
// 用 Electron 官方 API，保证设置界面的"开机自启"开关真正写入系统，而不只是存配置。
// 启动参数复用 launch-pet.vbs 的方式：app 目录 + --no-sandbox --disable-gpu。
function syncAutoLaunch(enabled) {
  try {
    app.setLoginItemSettings({
      openAtLogin: !!enabled,
      path: process.execPath,
      args: [app.getAppPath(), '--no-sandbox', '--disable-gpu']
    });
    safeLog('OK 开机自启已' + (enabled ? '开启' : '关闭') + ' ' + new Date().toISOString());
    return true;
  } catch (err) {
    safeLog('FAIL 开机自启设置失败: ' + err.message + ' ' + new Date().toISOString());
    return false;
  }
}

// 应用设置
function applySettings(settings) {
  // 开机自启：设置为 true（含缺省）时写入系统登录项，显式 false 时移除
  syncAutoLaunch(settings.startup !== false);

  // 设置窗口置顶
  if (mainWindow) {
    mainWindow.setAlwaysOnTop(settings.topmost);
    
    // 通知渲染进程应用设置
    mainWindow.webContents.send('apply-settings', settings);
  }
}