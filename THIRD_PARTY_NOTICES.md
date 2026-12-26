# Third-Party Open-Source Notices & Credits

## 非官方二次创作声明

本作品为《酒鬼女神的酒诡》的非官方二次创作桌面宠物，由个人粉丝制作，完全免费开源。原作及相关角色的权利归各自权利人所有。本作品未获官方背书。

## 桌面宠物架构与灵感致谢

1. **PC2005-cloud/dsh-pet** — MIT License (Copyright (c) 2026 PC2005-cloud)
   - https://github.com/PC2005-cloud/dsh-pet
   - 参考其独立 Electron 透明置顶局部小窗防 Windows DWM 黑屏架构、多屏工作区物理边界、三段接力睡觉状态机与 `pet pack` 热切换设计。
2. **seawhilt/dafeiyu** — MIT License (Copyright (c) 2026 QCYTSN, seawhilt)
   - https://github.com/seawhilt/dafeiyu
   - 参考其屏幕左右边缘斜探头偷看、右键弹弓弹射、身体分区互动（摸头/戳身/碰尾）以及多 Coding Agent 本地事件联动思路。
3. **1190fasheqi/dafeiyu-pet** — MIT License (Copyright (c) 2026)
   - https://github.com/1190fasheqi/dafeiyu-pet
   - 参考其喂食面板、斜体心声气泡、鼠标穿透托盘恢复、实时天气气泡与系统硬件占用提醒思路。

## 桌面运行与打包依赖

4. **Electron** — [MIT License](https://github.com/electron/electron/blob/main/LICENSE)
   - 桌面透明窗口、系统托盘、隔离预加载脚本和 IPC 通信基于 Electron。
5. **electron-userland/electron-builder** — [MIT License](https://github.com/electron-userland/electron-builder/blob/main/LICENSE)
   - 用于构建 Windows x64 单文件便携程序。
6. **Microsoft Windows PowerShell、WinRT 与 Shell32**
   - 听歌联动参考 `GlobalSystemMediaTransportControlsSessionManager`；全屏自动免打扰参考 `SHQueryUserNotificationState`。运行时调用系统原生组件，未随包分发任何微软系统二进制文件。

## 原作资产声明

《酒鬼女神的酒诡》（*Drunken Goddess Reflux* / *PUKEY GODDESS SHOT TRICK*）相关原版美术、音频、语音与字体版权归原作者（WHO YOU / Alliance Arts / odyk 等）所有。本开源仓库与便携发布包均不包含任何原作游戏二进制、原画或语音素材。
