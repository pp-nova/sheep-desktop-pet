#!/usr/bin/env node
'use strict';

/**
 * DeskPet Hook 脚本 — WorkBuddy 工作状态触发器（L2）
 *
 * 安装方式（由 AI 引导写入 ~/.workbuddy/settings.json，勿用 ~/.codebuddy）：
 * {
 *   "hooks": {
 *     "SessionStart":     [{"type":"command","command":"node <桌宠目录>/hooks/pet-hook.js SessionStart"}],
 *     "SessionEnd":       [{"type":"command","command":"node <桌宠目录>/hooks/pet-hook.js SessionEnd"}],
 *     "UserPromptSubmit": [{"type":"command","command":"node <桌宠目录>/hooks/pet-hook.js UserPromptSubmit"}],
 *     "PreToolUse":       [{"type":"command","command":"node <桌宠目录>/hooks/pet-hook.js PreToolUse"}],
 *     "PostToolUse":      [{"type":"command","command":"node <桌宠目录>/hooks/pet-hook.js PostToolUse"}],
 *     "Stop":             [{"type":"command","command":"node <桌宠目录>/hooks/pet-hook.js Stop"}],
 *     "Notification":     [{"type":"command","command":"node <桌宠目录>/hooks/pet-hook.js Notification"}],
 *     "PreCompact":       [{"type":"command","command":"node <桌宠目录>/hooks/pet-hook.js PreCompact"}]
 *   }
 * }
 * <桌宠目录> 会被替换成实际安装路径（如 ~/workbuddy-deskpet）。
 *
 * Hook 事件 → 宠物状态映射表：
 *   SessionStart       → idle      会话开始，默认待机
 *   SessionEnd         → sleeping  会话结束，睡觉
 *   UserPromptSubmit   → thinking  用户发消息，思考（气泡显示用户消息文本，并缓存供完成播报）
 *   PreToolUse         → working   工具调用前，工作
 *   PostToolUse        → working   工具调用后，保持工作（气泡显示工具名；tool_response 报错 → failed）
 *   Stop               → happy     任务正常完成（stop_hook_active=false 时，气泡"✅ 任务完成：<消息>"）
 *   Notification       → happy     idle_prompt（AI 等待用户） / failed（error） / attention（其他）
 *   PreCompact         → idle      上下文压缩前，回待机
 *
 * 任务文字气泡（L3）：UserPromptSubmit/PostToolUse/Stop/Notification 随状态 POST 一条 text，
 * 桌宠显示在头顶气泡里（见 renderer.js 的 trigger-text 监听）。
 * 失败状态（L4）：PostToolUse 的 tool_response.is_error 或 Notification 的 error 类型 → failed。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

// ========== 配置 ==========
const PET_HOST = '127.0.0.1';
const PET_PORT = 18920;
const POST_TIMEOUT = 100; // ms，不阻塞 WorkBuddy 主流程

// 用户最后一条消息缓存（hook 每次调用是独立进程，靠临时文件跨调用传递）
// 用系统临时目录而非 /tmp，保证 Windows 也能用
const LAST_PROMPT_FILE = path.join(os.tmpdir(), 'deskpet-last-prompt.txt');

// 读并清空用户最后一条消息缓存
function takeLastPrompt() {
  try {
    const raw = fs.readFileSync(LAST_PROMPT_FILE, 'utf8');
    fs.unlinkSync(LAST_PROMPT_FILE); // 用完即删，避免重复播报
    return raw.replace(/\s+/g, ' ').trim();
  } catch (e) { return ''; }
}

// 缓存用户消息（截断 40 字）
function saveLastPrompt(prompt) {
  try {
    const clipped = prompt.replace(/\s+/g, ' ').trim();
    fs.writeFileSync(LAST_PROMPT_FILE, clipped.length > 40 ? clipped.slice(0, 40) + '…' : clipped, 'utf8');
  } catch (e) { /* 临时文件失败不影响主流程 */ }
}

// 截断工具文本（气泡宽度有限）
function clip(s, n) {
  const t = (s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

// 伴随启动：桌宠未运行则自动拉起（start-pet.sh 会先探活再启动）
// 本脚本位于 <桌宠目录>/hooks/ 下，上级目录就是桌宠根目录 → 自动推断，无需硬编码路径
const { exec } = require('child_process');
const START_PET_SCRIPT = path.join(__dirname, '..', 'start-pet.sh');

// ========== Hook 事件 → 宠物状态映射表 ==========
const HOOK_MAP = {
  'SessionStart':     'idle',
  'SessionEnd':       'sleeping',
  'UserPromptSubmit': 'thinking',
  'PreToolUse':       'working',
  'PostToolUse':      'working',
  'PreCompact':       'idle',
};

// ========== 读取 stdin JSON（WorkBuddy 传入的 payload） ==========
function readStdinJson() {
  return new Promise(function (resolve) {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', function (chunk) { data += chunk; });
    process.stdin.on('end', function () {
      try { resolve(JSON.parse(data)); }
      catch (e) { resolve({}); }
    });
    if (process.stdin.isTTY) resolve({});
  });
}

// ========== POST 状态到桌面宠物 HTTP 服务 ==========
// text 为可选的任务文字气泡内容（用户消息/工具名），不传则只切状态
function postState(state, text) {
  return new Promise(function (resolve) {
    const body = JSON.stringify(text ? { state: state, text: text } : { state: state });

    const req = http.request({
      hostname: PET_HOST,
      port: PET_PORT,
      path: '/state',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, function (res) {
      res.resume();
      res.on('end', resolve);
    });

    req.setTimeout(POST_TIMEOUT, function () {
      req.destroy();
      resolve(); // 超时静默失败，不阻塞 WorkBuddy
    });

    req.on('error', resolve); // 桌宠未运行时静默忽略
    req.write(body);
    req.end();
  });
}

// ========== 主流程 ==========
async function main() {
  const hookEventName = process.argv[2];
  const payload = await readStdinJson();

  // SessionStart：伴随启动——桌宠未运行则自动拉起，上报 idle
  if (hookEventName === 'SessionStart') {
    // 路径含中文/空格时加引号；Windows 用 cmd 执行 bash
    exec('bash "' + START_PET_SCRIPT + '"', () => {
      // Windows 下 Electron 冷启动较慢，等 800ms 再上报 idle
      setTimeout(() => {
        postState('idle').then(() => {
          process.stdout.write('{}');
          process.exit(0);
        });
      }, 800);
    });
    return;
  }

  // Stop 事件：任务正常结束 → happy + 完成气泡（复用用户最后一条消息）
  if (hookEventName === 'Stop') {
    if (!payload.stop_hook_active) {
      const lastPrompt = takeLastPrompt();
      const text = lastPrompt ? ('✅ 任务完成：' + lastPrompt) : '✅ 任务完成！';
      await postState('happy', text);
    }
    process.stdout.write('{}');
    process.exit(0);
  }

  // Notification 事件：idle_prompt = AI 完成等待用户 → happy；error = 任务失败 → failed
  if (hookEventName === 'Notification') {
    const notifType = payload.notification_type || '';
    if (notifType === 'idle_prompt') {
      await postState('happy', '✅ 任务完成！');
    } else if (notifType === 'error' || /error|fail/i.test(notifType)) {
      await postState('failed', '❌ 任务出错，看看怎么回事');
    } else {
      await postState('attention');
    }
    process.stdout.write('{}');
    process.exit(0);
  }

  // 未知事件：直接退出（PreToolUse 必须返回 allow）
  if (!hookEventName || !(hookEventName in HOOK_MAP)) {
    if (hookEventName === 'PreToolUse') {
      process.stdout.write(JSON.stringify({ decision: 'allow' }));
    } else {
      process.stdout.write('{}');
    }
    process.exit(0);
  }

  const targetState = HOOK_MAP[hookEventName];

  // ========== 任务文字气泡：抓取事件文本随状态一起上报 ==========
  let bubbleText = '';

  if (hookEventName === 'UserPromptSubmit') {
    // 用户刚发消息 → 缓存消息（供 Stop 时播报"任务完成"），气泡显示任务，宠物进入思考
    const prompt = (payload.prompt || payload.text || '').replace(/\s+/g, ' ').trim();
    saveLastPrompt(prompt);
    if (prompt) {
      bubbleText = '📝 ' + clip(prompt, 40);
    }
  } else if (hookEventName === 'PostToolUse') {
    // 工具调用完成 → 检查是否出错；无错则气泡显示"用了什么工具"
    const toolName = payload.tool_name || payload.toolName || '';
    const toolResp = payload.tool_response || payload.toolResponse || {};
    const isToolError = !!(toolResp && (
      toolResp.is_error === true ||
      toolResp.isError === true ||
      (toolResp.error && toolResp.error !== '')
    ));
    if (isToolError) {
      await postState('failed', '❌ ' + (toolName ? clip(toolName, 20) : '工具') + ' 出错了');
      process.stdout.write('{}');
      process.exit(0);
    }
    if (toolName) {
      bubbleText = '🔧 正在用 ' + clip(toolName, 20);
    }
  }

  await postState(targetState, bubbleText);

  // PreToolUse 必须返回 allow 决策，否则 WorkBuddy 会拒绝工具调用
  if (hookEventName === 'PreToolUse') {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  } else {
    process.stdout.write('{}');
  }

  process.exit(0);
}

main().catch(function () {
  process.stdout.write('{}');
  process.exit(0);
});
