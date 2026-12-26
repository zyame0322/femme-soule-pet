# 给万魔殿添加互动

## 只改一个文件

在 `src/renderer/interactions/index.js` 新增一个同步注册函数，并将它加入 `extensions` 列表。每个函数独立运行，注册失败会撤销该函数已注册的动作。先注册带有 `dispose` 的动作，再启动计时器或监听器，这样中途失败也能清理资源。重启桌宠后，右键打开吧台就能看到新菜单项。下面的小游戏每次点击掷一枚六面骰。

```js
const registerDice = registry => registry.register({
  id: 'tavern-dice',
  label: '🎲 掷一枚骰子',
  order: 30,
  isEnabled: ({ paused, state }) => !paused && state.mode === 'idle',
  run({ showBubble, audio, packManifest }) {
    const points = 1 + Math.floor(Math.random() * 6);
    audio.play('click', { file: packManifest.sfx?.click });
    showBubble({ text: `掷出了 ${points} 点！这次算骰子请客，嘻嘻。` });
    return points;
  },
});
extensions.push(registerDice);
```

## 接口约定

- `id` 用英文字母开头，后续可用英文、数字及 `_ . : -`，最多 64 个字符且不能重复。`order` 默认 100，小的排前面，同值按注册顺序排列。`group` 默认 `interaction`，用于菜单分隔。
- `isVisible(ctx)` 控制显示，`isEnabled(ctx)` 控制可用性。两者同步返回布尔值，点击时会重新检查。`run(ctx, payload)` 支持异步。直接调用时可用 `await registry.trigger(id, ctx, payload)` 获取 `{ ok, result }` 或 `{ ok: false, error }`。
- 每次调用的 `ctx` 提供当前的 `config`、`packManifest`、`state`、`paused`、`audio` 和 `showBubble`。按只读方式使用配置和角色包。昵称要遵守 `persona.nicknameAllowed` 和 `romanceAllowed`，音效使用事件键，角色包可通过 `sfx` 覆盖，气泡只传普通文本。
- 定时互动可从 `options` 取初始 `config`、`getState()` 和 `showBubble`。每次触发时用 `options.getContext()` 获取最新角色包和音频接口。在 `onConfigUpdated(config)` 和 `onPauseChanged(paused)` 中同步开关，触发前检查专注和睡眠状态。在 `dispose()` 中清理计时器和监听器。调用注册时返回的注销函数也会触发清理。

较复杂的互动可拆成独立模块，再在入口导入并注册。无需改动核心文件，也无需添加依赖。用可注入的随机数与计时器测试边界条件，运行 `node --test tests/settings-and-plugins.test.js` 检查结果。
