# 角色包约定

默认使用 [Q 版透明 WebM 包](femme-chibi-webm/pack.json)。旧配置中的 `femme-official-demo` 启动时自动迁移到 `femme-chibi-webm`。在仓库根目录执行以下命令灌装并严格检查默认包。便携版仅内置该包的清单和 WebM，音效由程序合成。

```powershell
python scripts/step2_chibi_tools.py hydrate-pack
node scripts/validate_pack.mjs --pack femme-chibi-webm --strict-assets
```

开发模式下可在托盘「切换角色包」中试用 [WebM 示例包](femme-official-demo/pack.json)或 [Q 版精灵图模板包](femme-chibi-spritesheet-template/pack.json)。启动时传入 `--dev`，未打包时也可设置 `FEMME_PET_DEV=1`。托盘切换只影响当前会话，保留醉意、专注倒计时、触碰冷却和静音设置。可在开发模式的偏好设置中保存启动默认包。

启动时缺少目录或清单无效会显示诊断画布。运行中切换失败会保留原包。WebM 和精灵图包都至少需要一个待机、动作或睡眠片段。缺片或加载超过 8 秒时显示占位画布，一次性动作在 1.2 秒后结束，暂停时间不计入。`live2d` 仅显示占位提示。

## 制作与验证

在仓库根目录执行。精灵图模式使用 Pillow 和 NumPy，无需 FFmpeg。把待机 A 的 8 张透明帧按顺序命名为 `01.png` 到 `08.png`，放入 `frames/idle_a/`。

```powershell
$pack = "pet-packs/femme-chibi-spritesheet-template"
python scripts/pack_webm_pipeline.py --mode spritesheet --src frames/idle_a --out "$pack/sprites/idle_a.png" --preview "$pack/preview.html" --meta-out "$pack/sprites/idle_a.json"
node scripts/validate_pack.mjs --pack femme-chibi-spritesheet-template
```

脚本按文件名排序，以 Alpha 大于 16 的轮廓测量每帧。整组共用同一缩放比例，脚底中心对齐到每格的水平中点和地面线。默认每格 640×360，`--ground-ratio 0.92` 对应脚底下边界 331。默认列数为帧数平方根向上取整，可用 `--cols` 指定。若帧数或布局有变化，把输出的片段 JSON 更新到清单。打开离线 `preview.html` 可暂停、逐帧检查透明边缘和脚底位置。

WebM 模式需要 FFmpeg。省略 `--manifest` 会按源文件名的小写主干输出。指定清单时，只转码文件名与 `sourceHint` 匹配的 MP4，忽略大小写，输出到清单指定的 `webm/` 相对路径。日志列出未匹配项。睡眠路径等没有提示的片段需单独准备。

```powershell
$pack = "pet-packs/femme-official-demo"
python scripts/pack_webm_pipeline.py --src extracted_assets/01_Videos/Fam_GreenScreen --manifest "$pack/pack.json" --out "$pack/webm" --preview "$pack/preview.html"
npm.cmd run pack:validate
node scripts/validate_pack.mjs --pack femme-official-demo --strict-assets --json
```

默认校验脚本所在仓库的全部角色包。`pack.json` 最大 2 MiB，对象和数组最多嵌套 32 层。清单结构或媒体引用无效时，校验返回退出码 1，应用也会拒绝该包。请勿使用 Windows 保留设备名、非法文件名字符、越界链接或与用途不符的扩展名。未放入本地媒体时会列出警告，使用 `--strict-assets` 可将缺件也视为错误。`--json` 只输出机器可读的结果。

## 自定义音效

默认音量为 `audio.sfxVolume: 0.20`，可在偏好设置中调节，范围 0–1。静音、暂停和专注时不播放。内置音效无需准备文件。若要替换点击或摸头时的泡泡声，可把自制短音效放在自定义角色包的 `audio/bubble.ogg`，在 `pack.json` 顶层添加 `sfx.click` 映射。

```json
{
  "sfx": { "click": "audio/bubble.ogg" }
}
```

其余事件键为 `drink`（饮品）、`stageChange`（切换醉意）、`focusEnd`（专注结束）和 `special`（彩蛋或提醒）。未配置、缺少文件或播放失败时回退到本地合成。严格资源检查会报告清单中指定但缺失的文件。

## 清单字段

| 字段 | 填写方式 |
| --- | --- |
| `animations.idle` | A、B、C 各自对应一个片段数组，可用正数 `weight` 调整抽取权重。省略 B 或 C 时沿用 A。 |
| `animations.actions` | `drink_B`、`puke`、`focusIdle` 等动作名各对应一个片段对象。 |
| `animations.sleep` | `start`、`loop`、`end` 各自对应一个数组。WebM 使用路径字符串，精灵图使用片段对象。 |
| `canvas` | 精灵图可选。宽高为 64–4096 的整数，默认 640×360。运行时长边最多 2048 像素，短边不足 64 像素时补透明留白。每帧等比缩放，水平居中。`groundYRatio` 大于 0 且不超过 1，生成时请用相同的 `--ground-ratio`。 |
| `canvas.visualInsets` | 可选。用 `top`、`right`、`bottom`、`left` 四个 0–0.49 的比例标明正方形舞台四周的透明边距。片段的 `visualInsets` 可整组覆盖默认值。未配置时按整个窗口判断碰撞。 |
| 片段的 `behavior`、`baselineRatio` | 均可选。仅支持 `wall-crawl`，在待机时沿工作区四边顺时针爬行。此类片段的 `top` 可达 0.75，上下边距之和、左右边距之和均不得超过 0.90。基线比例取 0.5–1，优先于底边距。例见 [C01](femme-chibi-webm/pack.json)，基线为 0.95，越线发梢可覆盖任务栏。 |
| `hitZones` | 各部位的 `x` 和 `y` 区间按媒体画面归一化为 0–1，不计入窗口内等比缩放产生的留白。 |
| `drinks` | 每项含 `id`、`name`、虚拟醉意增量 `delta`，可指定 `action` 和 `sfx`。回复从 `lines` 随机选取，兼容旧版单句 `line`。内置酒单的 `lineSources` 与每句对白一一对应，均为「原创拟写」。关闭恋爱互动时跳过 `romanceLineIndices` 标记的台词，索引从 0 开始。 |
| `sfx`、`lines` | 音效路径与本地台词池。连戳台词 `lines.pokeMemory` 按第 1–5 次依次排列，第 5 句应明确叫停。 |

## 本地素材

- `webm-alpha` 的待机和动作片段使用 `{"file":"webm/bow.webm"}`。`sprite-sheet` 只接受 PNG 和 WebP，可混用下列两种片段。图集按行播放，行列数各 1–256，宽高须分别能被列数和行数整除。省略 `frames` 时播放全部格子。帧序列按数组顺序播放，最多 256 帧。单个片段按 URL 去重后，解码总像素数不得超过 67,108,864。`fps` 默认为 10，大于 0 且不超过 120。
  - 图集 `{"file":"sprites/bow.png","cols":3,"rows":2,"frames":6,"fps":10,"loop":false}`
  - 帧序列 `{"frames":["sprites/a.png","sprites/b.webp"],"fps":8,"loop":true}`
- 自定义音效可使用 `.wav`、`.ogg`、`.mp3` 和 `.m4a`。主进程核对包内相对路径和链接的实际目标，仅下发用途相符的现有普通文件。空格、中文和 `#` 无需自行编码。媒体目录和 `preview.html` 已被 Git 忽略。
- 以[人设卡](../docs/CHARACTER_PROFILE_FEMME_SOULE.md)第 2 节为准。正面画面左侧是角色右侧，炭黑角、黑底白正十字眼。画面右侧是浅灰角、白底玫红瞳。额前正中保留白挑染。转向禁止水平镜像。
- Windows 实机仍需检查透明通道、动作衔接、热区、音效和不同缩放下的显示效果。
