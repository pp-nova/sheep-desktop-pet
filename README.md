# 🐑 小羊桌宠（WorkBuddy 联动版）

> A bipedal sheep desktop pet that follows your cursor, rolls around, and comes with a WorkBuddy-powered assistant for web search & chat.

一只会待机、走路、跳跃、翻滚的双脚站立小绵羊桌宠，双击可打开「小羊助理」——一个能联网搜索、抓取网页、划词即问的 AI 助手。

> **隐私优先**：本仓库不包含任何作者的云服务凭证。每个使用者接入**自己的** WorkBuddy 云服务，消耗自己的积分。你的配置只保存在本机，不会上传、不会随程序分发。

---

## 功能一览

- 桌宠动作：待机呼吸、四帧走路、二段跳、前滚翻、伸懒腰、打瞌睡惊醒、抖毛掉绒、撒花庆祝
- 互动：单击跳、二段跳翻滚回原位、鼠标跟随、拖拽、右键菜单、隐藏/唤回
- 小羊助理：双击小羊打开，支持多轮对话、联网搜索、网页抓取
- 划词即问：任意应用选中文字，按 `Ctrl+Alt+E`（旧键 `Ctrl+Shift+Q` 兼容）唤起解释 / 翻译 / 总结 / 润色
- 开机自启：设置界面一键开关
- 眼珠转动、眨眼、毛线球互动等细节彩蛋

---

## 一、快速开始（使用者）

### 方式 A：下载打包好的 exe（最简单）
1. 到本仓库 **Releases** 页下载 `小羊桌宠-win-x64` 安装包或免安装版
2. 解压 / 安装后运行，桌宠出现在桌面右下角
3. 双击小羊打开助理，会引导你接入云服务（见下方「接入你自己的 WorkBuddy 云服务」）

### 方式 B：从源码运行
需要 [Node.js 18+](https://nodejs.org/) 与 npm。

```bash
git clone <你的仓库地址>.git
cd 小绵羊桌宠
npm install
npm start
```

> `npm install` 会从 npm 安装 Electron 与 WorkBuddy 云服务 SDK。首次启动桌宠即出现在桌面。

---

## 二、接入你自己的 WorkBuddy 云服务

助理的 AI 能力来自 **WorkBuddy 云服务**。请接入你自己的应用配置，**不要使用作者的凭证**（仓库里也没有）。

### 第 1 步：开通你自己的云应用
1. 打开 WorkBuddy，让它帮你「为这个小羊桌宠开通云服务」（WorkBuddy 会引导确认并创建应用）
2. 开通成功（LLM 能力开启）后，你会拿到一套 **publicConfig**，形如：
   ```json
   {
     "endpoint": "https://xxx.app.workbuddy.host",
     "oauthRelayBaseUrl": "https://www.workbuddy.cn/v2/as/genie-baas/oauth",
     "publishableKey": "wbpk_...",
     "resourceId": "wbcs_...",
     "applicationId": "wbapp_..."
   }
   ```

### 第 2 步：填入桌宠（二选一）

**方式 1：应用内填写（推荐，不用改文件）**
1. 双击小羊打开助理 → 点右上角 `⚙`
2. 在「① 接入你自己的 WorkBuddy 云服务」里填入：
   - Endpoint：`endpoint`
   - Publishable Key：`publishableKey`
   - OAuth 中转地址：`oauthRelayBaseUrl`（可留默认）
3. 点「保存云服务」，提示「已保存并生效」即可开始聊天

**方式 2：配置文件**
1. 把 `cloud-config.example.json` 复制为 `cloud-config.json`
2. 填入你自己的 `endpoint` / `publishableKey` / `oauthRelayBaseUrl`
3. 重启桌宠

> 无论哪种方式，配置都写到**系统用户目录**（Windows：`%APPDATA%\Electron\` 或 `%APPDATA%\desktop-pet\`），不会写进项目目录，也不会被 git 跟踪。

### 关于隐私与积分
- `publishableKey` 只标识「哪个应用」，本身不含权限，服务端会校验来源
- 模型调用消耗的是**你自己的** WorkBuddy 积分，与作者无关
- 本程序不会收集、上传你的配置或对话内容

### 没有云服务？用备用接口
如果你没有 WorkBuddy 云服务，也可在同一个设置面板「② 备用接口」里填任意 OpenAI 兼容接口（地址 / API Key / 模型名）。同样只保存在本机。

> 说明：WorkBuddy 云服务对请求来源有校验策略，桌面端能否用你的 publicConfig 正常调用取决于当前服务端策略；若遇到 `login_required` / 来源校验失败，可改用备用接口。

---

## 三、快捷键

| 操作 | 快捷键 |
|---|---|
| 显示 / 隐藏桌宠 | `Ctrl+Shift+P` |
| 划词即问 | `Ctrl+Alt+E`（兼容 `Ctrl+Shift+Q`） |

---

## 四、从源码打包 exe（开发者）

```bash
npm install
npm run dist
```

产物在 `dist/` 目录。打包配置见 `package.json` 的 `build` 字段。打包不会包含任何个人配置（`.gitignore` 与打包 ignore 双重保证）。

---

## 五、目录结构

| 文件 | 作用 |
|---|---|
| `main.js` | Electron 主进程：窗口、托盘、云服务、划词、开机自启 |
| `renderer.js` / `index.html` / `styles.css` | 桌宠本体与动画 |
| `chat.js` / `chat.html` / `chat.css` | 小羊助理窗口 |
| `web-tools.js` | 联网搜索与网页抓取 |
| `assets/` | 小羊各状态图片、眼珠图层 |
| `cloud-config.example.json` | 云服务配置模板（请复制填写，不要提交真实值） |

---

## 六、隐私说明

- 仓库与安装包均**不含**作者的 `publishableKey` / `resourceId` / `applicationId`
- 所有个人配置写入系统用户目录，随程序分发与 git 提交都不会泄露
- 若你曾把真实配置放进项目目录，程序首次启动会自动迁移到用户目录；确认无误后可从项目目录删除该文件

MIT License.
