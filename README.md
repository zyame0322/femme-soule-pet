<p align="center">
  <img src="./docs/banner.png" alt="FEMME SOULE PET — 梵·醺儿独立透明桌面宠物" width="100%" />
</p>

<h1 align="center">Femme Soule Pet · 梵·醺儿桌面宠物</h1>

<p align="center">
  <strong>《酒鬼女神的酒诡》非官方个人粉丝二创 · Windows 独立透明桌面宠物（MIT 免费开源）</strong><br/>
  149 套自制 720p 透明 Q 版动画 · 12 款地狱特调三态变身 · 物理杯垫互动 · 脚下轻聊与 30 类记仇记忆
</p>

<p align="center">
  <a href="https://github.com/zyame0322/femme-soule-pet/releases/latest"><strong>📥 下载 Windows 单文件便携版（双击即玩）</strong></a>
  &nbsp;·&nbsp;
  <a href="./docs/ARCHITECTURE.md">架构文档</a>
  &nbsp;·&nbsp;
  <a href="./docs/ACTION_SEMANTICS_MAP.md">动作清单</a>
  &nbsp;·&nbsp;
  <a href="./THIRD_PARTY_NOTICES.md">致谢与版权声明</a>
</p>

---

> **⚠️ 非官方二次创作声明**  
> 本作品为《酒鬼女神的酒诡》（*Drunken Goddess Reflux* / *PUKEY GODDESS SHOT TRICK*）的非官方个人粉丝二次创作桌面宠物，**完全免费开源（MIT License）**，未获官方背书。  
> 分发包与源码仓库中 **不包含任何游戏原版解包美术、原版语音或原版音频文件**（0 原版语音版权风险），全部 156 套（启用 149 套）透明动作均为粉丝自制 Q 版素材；原作与角色权利归各自权利人所有。

---

## ✨ 核心特性

- **🎭 149 套自制 720p 透明 Q 版动画**
  - 基于独立 Electron 透明置顶小窗，支持多屏物理边界漫游、拖动拎起、自由落体与贴边探头爬墙。
- **🍸 12 款地狱特调与三态变身**
  - 右键「请她喝一杯」或双击角色呼出酒单，根据醉意实时在 **清醒 (Stage A) → 微醺 (Stage B) → 烂醉 (Stage C)** 间切换，三杯上头还有机会触发 **粉毛小绵羊**、破壁摇滚手、抛酒杯等名场面。
- **🪩 实体物理杯垫 & 熟睡软托盘**
  - 独立透明物理杯垫可随意拖动拍飞弹射；困倦或哄睡时，杯垫自动变为熟睡软托盘；支持摸头撒娇、连戳身体抗议与耳朵/角/尾巴分区反馈。
- **💬 脚下独立轻聊 & 头顶分段气泡（30 类互动记忆）**
  - 按全局快捷键 `Alt + Shift + C`（偏好设置可开关）或点杯垫 `💬` 即可在角色脚下呼出轻聊条；回复自动拆分为 1–4 颗独立气泡逐颗冒出、逐个柔和消散。
  - 内置 30 类桌面互动记忆（刚把她拎起来晃、拍飞杯垫、戳醒她睡觉等），聊天时会当场找你“算旧账”。
- **🧠 多模型 AI 自由接入（隐私本机加密）**
  - 内置 **DeepSeek / OpenAI GPT / Google Gemini / MiniMax / 本机 Ollama / 自定义 OpenAI 兼容接口** 预设。
  - API Key 通过 Windows DPAPI（Electron `safeStorage`）加密存于本机，绝不经过第三方中转；未填 Key 也可作为纯本地桌宠零门槛游玩。
- **🎧 听歌联动 · 收杯专注 · 桌面小管家**
  - Windows 双通道系统媒体识别（支持网易云音乐 / QQ 音乐 / 酷狗 / 浏览器等），跟着节奏摇头晃脑；
  - 支持收杯专注计时、城市天气气泡、CPU/内存高负载酒馆提醒以及本机 **AI Agent Hook**（Coding Agent 任务跑完时弹气泡喊你拍板）。
- **⚡ 单文件便携 · 开机自启**
  - Windows 单文件 `.exe` 放到任意目录双击即跑，内置开机自动启动开关（挪动程序位置后重开自动校准路径）。

---

## 📥 快速上手（普通玩家推荐）

1. 前往本仓库右侧的 **[Releases](https://github.com/zyame0322/femme-soule-pet/releases/latest)** 页面；
2. 下载 `femme-soule-pet-0.1.0-portable-x64.exe`（已内置全部 156 套自制透明 Q 版动画与本地低通物理拟音）；
3. 放到任意固定文件夹（建议避开临时下载目录），**双击即可运行**；
4. 常用操作：
   - **右键角色 / 托盘图标**：请她喝一杯、哄她睡觉、收杯专注、开启偏好设置；
   - **`Alt + Shift + C`**：一键呼出/收起脚下轻聊输入条（可在「偏好设置 → AI 与本机接口」填入自己的模型 Key）。

---

## 🛠️ 开发者从源码运行

环境要求：Windows 10/11 + Node.js `>= 22.12.0`

```bash
# 1. 克隆纯净源码仓
git clone https://github.com/zyame0322/femme-soule-pet.git
cd femme-soule-pet

# 2. 安装依赖
npm install

# 3. 从 Release 下载开发者动作资源包 femme-chibi-webm-assets-v0.1.0.zip
#    解压至仓库根目录，确保存在 pet-packs/femme-chibi-webm/webm/*.webm

# 4. 启动桌宠（或带调试角标启动）
npm start
# npm run dev

# 5. 运行语法校验与全量单元测试
npm run check:syntax
npm test

# 6. 打包 Windows 单文件便携版
npm run build:portable
```

---

## 📜 开源协议与致谢

- 代码部分基于 [MIT License](./LICENSE) 开源；
- 架构参考、第三方开源库与版权归属详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
