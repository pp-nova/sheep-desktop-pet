const { ipcRenderer } = require('electron');

const messagesEl = document.getElementById('messages');
const inputEl = document.getElementById('user-input');
const sendBtn = document.getElementById('send-btn');
const panel = document.getElementById('settings-panel');
const cfgBase = document.getElementById('cfg-base');
const cfgKey = document.getElementById('cfg-key');
const cfgModel = document.getElementById('cfg-model');

// 对话上下文（拉取配置后由主进程补上 system 消息）
let history = [];
let sending = false;
let currentBubble = null;
let currentText = '';

// 拉取已保存的 API 配置
ipcRenderer.invoke('chat-get-config').then((cfg) => {
  if (cfg && cfg.apiKey) {
    cfgBase.value = cfg.baseURL || '';
    cfgKey.value = cfg.apiKey || '';
    cfgModel.value = cfg.model || '';
  }
});

function scrollBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function addMessage(role, text, cls) {
  const wrap = document.createElement('div');
  wrap.className = 'msg ' + role + (cls ? ' ' + cls : '');
  if (role === 'assistant') {
    const av = document.createElement('div');
    av.className = 'avatar';
    av.textContent = '🐑';
    wrap.appendChild(av);
  }
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
  scrollBottom();
  return bubble;
}

function setSending(v) {
  sending = v;
  sendBtn.disabled = v;
  inputEl.disabled = v;
}

function send() {
  if (sending) return;
  const text = inputEl.value.trim();
  if (!text) return;

  addMessage('user', text);
  history.push({ role: 'user', content: text });
  inputEl.value = '';
  setSending(true);

  // 先放一个空的助手气泡，随后流式填充
  const wrap = document.createElement('div');
  wrap.className = 'msg assistant';
  const av = document.createElement('div');
  av.className = 'avatar';
  av.textContent = '🐑';
  const bubble = document.createElement('div');
  bubble.className = 'bubble typing';
  wrap.appendChild(av);
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
  currentBubble = bubble;
  currentText = '';
  scrollBottom();

  ipcRenderer.send('chat-send', history);
}

sendBtn.addEventListener('click', send);
inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});

// 流式片段
ipcRenderer.on('chat-stream', (event, delta) => {
  if (!currentBubble) return;
  currentText += delta;
  currentBubble.textContent = currentText;
  currentBubble.classList.remove('typing');
  scrollBottom();
});

// 工具执行状态提示（联网搜索 / 爬取网页）
const TOOL_LABELS = {
  web_search: '🔍 正在联网搜索…',
  web_fetch: '🌐 正在读取网页…'
};
ipcRenderer.on('chat-tool', (event, info) => {
  if (!currentBubble) return;
  const label = (info && TOOL_LABELS[info.name]) || '⚙ 正在处理…';
  currentBubble.textContent = currentText ? (currentText + '\n' + label) : label;
  currentBubble.classList.add('typing');
  scrollBottom();
});

// 本轮完成
ipcRenderer.on('chat-done', (event, fullText) => {
  const finalText = fullText || currentText;
  if (currentBubble) {
    currentBubble.textContent = finalText;
    currentBubble.classList.remove('typing');
  }
  if (finalText) history.push({ role: 'assistant', content: finalText });
  currentBubble = null;
  currentText = '';
  setSending(false);
  inputEl.focus();
});

// 出错
ipcRenderer.on('chat-error', (event, err) => {
  if (currentBubble) {
    currentBubble.classList.remove('typing');
    currentBubble.textContent = '⚠ ' + (err && err.message ? err.message : String(err));
    currentBubble = null;
    currentText = '';
  } else {
    addMessage('assistant', '⚠ ' + (err && err.message ? err.message : String(err)), 'error');
  }
  setSending(false);
});

// ===== 划词即问：接收主进程抓到的选区，展示卡片并支持快捷意图 =====
const selContext = document.getElementById('selection-context');
const selTextEl = document.getElementById('sel-text');
let currentSelection = '';

const INTENT_PROMPTS = {
  explain: '请解释下面这段文字的含义，用简洁易懂的中文说明：',
  translate: '请把下面这段文字翻译成中文（如果原文已是中文，则翻译成英文），只给出译文：',
  summary: '请把下面这段文字总结成要点，用中文分条列出：',
  polish: '请润色下面这段文字，让它更通顺自然，并给出润色后的版本：'
};

function showSelection(text) {
  currentSelection = text || '';
  selTextEl.textContent = currentSelection || '（没有检测到选中的文字。请先在其他应用里选中一段文字，再按 Ctrl+Alt+E；也可以从托盘菜单点“划词即问”。）';
  selContext.style.display = 'block';
  inputEl.focus();
}

function hideSelection() {
  selContext.style.display = 'none';
  currentSelection = '';
}

ipcRenderer.on('chat-selection', (event, text) => {
  showSelection(typeof text === 'string' ? text : '');
});

document.getElementById('sel-close').addEventListener('click', hideSelection);

document.querySelectorAll('.sel-intent').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!currentSelection || sending) return;
    const intent = btn.dataset.intent;
    const prefix = INTENT_PROMPTS[intent] || '请帮我看看下面这段文字：';
    // 把指令和选区一起填进输入框并发送，走同一条 send() 链路
    inputEl.value = prefix + '\n\n' + currentSelection;
    hideSelection();
    send();
  });
});

// 标题栏按钮
document.getElementById('close-btn').addEventListener('click', () => {
  ipcRenderer.send('chat-close');
});
document.getElementById('clear-btn').addEventListener('click', () => {
  history = [];
  messagesEl.innerHTML = '';
  hideSelection();
  addMessage('assistant', '新对话已开始～ 有什么想聊的？');
});
document.getElementById('settings-btn').addEventListener('click', () => {
  panel.style.display = panel.style.display === 'none' ? 'flex' : 'none';
});
document.getElementById('cfg-cancel').addEventListener('click', () => {
  panel.style.display = 'none';
});
document.getElementById('cfg-save').addEventListener('click', async () => {
  const cfg = {
    baseURL: cfgBase.value.trim(),
    apiKey: cfgKey.value.trim(),
    model: cfgModel.value.trim()
  };
  if (!cfg.baseURL || !cfg.apiKey || !cfg.model) {
    addMessage('assistant', '请把接口地址、API Key、模型名称都填好再保存哦。', 'error');
    return;
  }
  await ipcRenderer.invoke('chat-save-config', cfg);
  panel.style.display = 'none';
  addMessage('assistant', '✅ 配置已保存到本机，可以开始聊天啦。');
});

// ===== 接入自己的 WorkBuddy 云服务 =====
const cloudEndpointEl = document.getElementById('cloud-endpoint');
const cloudPkeyEl = document.getElementById('cloud-pkey');
const cloudOauthEl = document.getElementById('cloud-oauth');
const cloudSaveBtn = document.getElementById('cloud-save');
const cloudStatusEl = document.getElementById('cloud-status');

function setCloudStatus(text, cls) {
  cloudStatusEl.textContent = text || '';
  cloudStatusEl.className = 'setting-status' + (cls ? ' ' + cls : '');
}

// 载入已保存的云服务配置
ipcRenderer.invoke('cloud-get-config').then((cfg) => {
  if (cfg) {
    cloudEndpointEl.value = cfg.endpoint || '';
    cloudPkeyEl.value = cfg.publishableKey || '';
    cloudOauthEl.value = cfg.oauthRelayBaseUrl || '';
    setCloudStatus('已接入云服务', 'ok');
  } else {
    setCloudStatus('未接入', 'err');
  }
});

cloudSaveBtn.addEventListener('click', async () => {
  const cfg = {
    endpoint: cloudEndpointEl.value.trim(),
    publishableKey: cloudPkeyEl.value.trim(),
    oauthRelayBaseUrl: cloudOauthEl.value.trim()
  };
  if (!cfg.endpoint || !cfg.publishableKey) {
    setCloudStatus('请填 endpoint 和 publishableKey', 'err');
    return;
  }
  setCloudStatus('保存中…', '');
  const res = await ipcRenderer.invoke('cloud-save-config', cfg);
  if (res && res.ok) {
    setCloudStatus('✅ 已保存并生效', 'ok');
    addMessage('assistant', '✅ 云服务已接入，现在可以聊天啦（消耗你自己的 WorkBuddy 积分）。');
  } else {
    setCloudStatus('保存失败：' + ((res && res.message) || '未知错误'), 'err');
  }
});

// 首次启动且两者都没配置时，自动展开设置引导用户接入
Promise.all([
  ipcRenderer.invoke('cloud-is-configured'),
  ipcRenderer.invoke('chat-get-config')
]).then(([cloudOk, chatCfg]) => {
  const hasFallback = chatCfg && chatCfg.apiKey && chatCfg.baseURL;
  if (!cloudOk && !hasFallback) {
    panel.style.display = 'flex';
    addMessage('assistant', '👋 第一次使用，请先接入你自己的 WorkBuddy 云服务（见下方设置），或配置备用接口。');
  }
});

inputEl.focus();
