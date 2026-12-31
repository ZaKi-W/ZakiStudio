# ZakiStudio × Vibe Motion｜Gemini 开发交接与待办

交接日期 2026-12-27。本文可直接交给有项目文件访问权限的 Gemini。完成后由 Codex 独立复核。

## 1. 给 Gemini 的任务

请在 ZakiStudio 当前工作区上继续开发。目标是让一条 1–3 分钟口播在连续的无限画布上由多个光标跟随讲解搭建，再让 AI 导演可以调用本地 Metal 引擎生成高光镜头。两套风格要能单独使用，最后再实现画布与实体之间的转场。

先读仓库 AGENTS.md 和本文，核对当前代码。按 A → B → C → D 推进，逐项记录证据。遇到某个平台或素材缺失，记录具体限制，继续其他可独立完成的工作。不要把示例参数、估算耗时或未实测的效果当作验收结果。

**请在原工作区继续。** 当前首版尚未提交，关键 JS、合成器、单测和进度文档仍是未跟踪文件。仅克隆远端或只看 git diff 都会漏掉这些文件。先执行 git status --short，保留现有工作。若换环境，请先确认下表里的源码都已随工作区带过去。未获要求不要提交、推送或清理现有改动。

| 资料 | 本机路径 |
|---|---|
| 工作区 | /Users/wangzijin/Documents/MyCode/ZakiStudio |
| 原始意图、API 与视觉规格 | /Users/wangzijin/Documents/AI-TEST/ZakiStudio-VibeMotion-TechSpec.md |
| 首版状态和最小调用示例 | technical-documentation/engineering/cursor-swarm-progress.md |
| 多光标参考 | /Users/wangzijin/Documents/AI-TEST/vibe-motion-pro/cursorswarm/ |
| 手机镜头参考 | /Users/wangzijin/Documents/AI-TEST/vibe-motion-pro/iphone18pro/metal/ |

原规格作为设计参考。本文列出与现状的差距、建议调整和验收方式。遵循用户最新指示。默认不自行操作桌面、不做视觉对比或深度测试。需要真实素材、试听、实机或视觉验收的部分，先准备复现步骤，未获明确要求时标为“待实测”，留给后续复核。不要上传用户视频或项目。参考 CursorSwarm 的 README 明示暂无许可证，本地 iphone18pro 也未找到明确许可证。未确认授权前按效果独立实现，不直接搬运代码、图形或标志。

## 2. 已有能力与入口

| 文件（相对仓库根目录） | 首版现状 |
|---|---|
| electron/ai-edition/vfx-cursor-swarm.js | 自包含浏览器脚本。固定母带逻辑坐标、测量 DOM、按依赖排程、相机关键帧、光标及标签、画框与媒体揭示、逐字与字号变化、直线、参考线、复制间距、尾声游走、讲者避让、音效事件。 |
| electron/ai-edition/vfx-scene-runtime.ts | 通过 Vite raw 嵌入脚本。已有 onFrame、导出 seek、音效预览、事件采集及 FFmpeg 混音入口。这里也是附加视频同步接入点。 |
| electron/ai-edition/vfx-sfx-offline.ts | 事件校验、纯函数音色合成、48 kHz 立体声 16 位 WAV 分块写入。当前只覆盖施工音效。 |
| src/lib/ai-edition/store/vfxStylePresets.ts | 已增设 cursor-swarm-canvas，旧库增量迁移。保留自定义、主动删除和空库行为。 |
| electron/ai-edition/vfx-direction.ts、vfx-storyboard.ts | 已有分镜 startSec、peakSec、endSec；当前通过提示词让 AI 填写 data-peak，未自动校验落点。 |
| electron/ai-edition/vfx-production.ts、vfx-draft.ts、vfx-packaging-service.ts | 策划、制作、审片、修复、版本归档和导出。保留失败回滚。 |
| src/components/ai-edition/v4/VfxPackagingStage.tsx | 预览 iframe 和播放控制。预览尺寸随窗口变化，必须与母带使用同一逻辑坐标。 |

首版调用约定如下。DOM 就绪后同步注册全部区域，再渲染。#viewport 直接包含 #world 和唯一的 video#base-video。区域绝对定位、互不嵌套。纯音频场景省略 speaker，自行隐藏 video。演示区可传 speaker 为 demo。已有场景必须向后兼容。

```js
const stage = ZakiVFX.cursorSwarm.createStage({
  viewport: "#viewport", canvas: "#world", theme: "paper",
  speaker: "#base-video", sound: true, soundVolume: 0.22
});
stage.addZone({ id: "a", target: "#a", start: 0, duration: 6, agents: 5 });
stage.addZone({ id: "b", target: "#b", start: 6, duration: 5, cameraTransitionSec: 0.7 });
stage.addCameraKeyframe(10.5, { x: 1200, y: 640, zoom: 0.65, transitionSec: 0.8 });
ZakiVFX.onFrame(t => stage.render(t));
```

data-swarm 支持 rect、media、text、line、master、duplicate、skip。data-peak 是成片绝对秒数。stage.ready 后可读取 stage.getAudioEvents()。保持所有视觉状态可由绝对时间恢复。不要依赖上一帧积分、运行时随机数或外部网络。禁止修改原始媒体与 AxcutDocument。

## 3. A 阶段｜完成 CursorSwarm

### A1　时序与分镜，优先处理

- [ ] 让多个语义分镜共享一个画布区域。保留稳定的区域和元素 ID，把分镜峰值映射到关键字、数字或图形完成时刻。检查重叠时间、无效区域、超出时长和不可能满足的依赖。冲突时优先保证重点可读，缩短或省略次要动作，向 AI 修复阶段提供具体诊断。
- [ ] 限制长段落的单次打字、拖拽时长，预留阅读停顿。避免任务同时挤在区域末尾。局部修改与剪辑重定时后，未变化区域的随机种子和构图应稳定。
- [ ] 增加具体测试用例。讲“以前三个小时，现在五分钟”时，先完成 3h，再复制并替换成 5min，两个数字各自到指定 peakSec 已完整可读，最后保留对照。随机跳转与正常播放得到同样的结果。

### A2　施工与构图

- [ ] 补齐嵌套母版和多副本依赖。现有连续兄弟尺寸启发式可能误判。显式标记优先，副本等待母版内部内容完成，拖动时显示母版轮廓和双箭头间距，到位再替换内容。覆盖异尺寸、不同文本和图片、连续多个副本。
- [ ] 钢笔从现有直线扩展到贝塞尔曲线，支持起止锚点、辅助线及路径完成。完善首区从 0 秒开始时的参考线入场、吸附闪烁与音效，避免依赖负时间。
- [ ] 修正光标在任务交接、复制中心和文字末尾的跳变。处理标签碰撞、视口外标签、速度微倾、尾声游走及区域间光标交接。缩放时保持标尺、尺寸和光标对齐。
- [ ] 中文多行、表情、富文本、字体加载与图片失败需有稳定降级。不要因逐字动画改变最终排版。长片避免每帧全量测量 DOM。
- [ ] 加强区域边界、自动取景、跨区路径和回访总览。兼顾横竖屏、字幕安全区、讲者小窗及手动运镜。小窗现按区域入口选角落，需检查移动途中遮挡。录屏或实操必须可正常阅读，纯音频不占人像位。

### A3　声音、导出与旧版复现

- [ ] 检查键盘密度、空格低音、参考线吸附、玻璃音和收尾和弦。试听前不宣称已调好。补齐暂停、静音、倍速、拖动时仍在播放的尾音处理。保留 sound:false 和 soundVolume，避免声音重复触发。
- [ ] 检查无原声、原声较短、无事件、超长音频、取消及 FFmpeg 异常退出。临时 WAV 应清理，失败不要覆盖旧文件。确认正式包编码器和混音滤镜可用。可选扩展旧版 whoosh/pop 事件，勿改变旧场景行为。
- [ ] 解决历史版本引用共享 input/scene-runtime.js 导致升级后重排的问题。归档运行时版本或冻结调度快照，旧项目可读，重开/分支/返工不漂移。覆盖归档、恢复、回滚。
- [ ] 准备 1–3 分钟的横屏和竖屏验收方案，覆盖真实口播、演示段、密集中文、回访、暂停和随机 seek。需授权后再做实机、视听及导出复核。相同时间对比逻辑状态和关键画面，区分编码误差与错帧。

## 4. B 阶段｜Metal 最小可用链路，尚未开始

先完成玻璃卡片和两套运镜，确认单个可编辑镜头能走通完整流程，再扩载体。

- [ ] 在 electron/ai-edition/native-engines/metal-stage/ 设计原生宿主、通用数学与灯光材质、载体、相机、后处理。通过 electron/ai-edition/vfx-metal-stage.ts 和沙盒 input/metal-stage.mjs 提供能力探针及渲染。开发态与正式包分开考虑，优先随包提供签名 helper，避免要求用户装 Xcode。
- [ ] 探针返回 available、reason、device、carriers、rigs 及编码能力。不支持时正常返回 JSON，自动改用同色系 CSS/WebGL 方案。禁止任意执行外部命令，限制输入路径、输出范围、尺寸、时长和采样数，支持进度、取消和失败清理。
- [ ] 实现玻璃卡片、金属倒角、磨砂折射、菲涅尔反射、灯带高光、PNG 贴图、翻转揭示和悬浮微倾。首版采用不透明影棚背景。H.264 yuv420p 不保留 Alpha，透明输出需另定格式。
- [ ] 提供高清 PNG 贴图生产流程，支持项目图片、指定视频帧和自包含 HTML/SVG。明确宽高比、裁切、安全边距、颜色与方向。归档贴图源、参数、引擎版本及成品，不能只留在 work/。按内容缓存，改一处文案只重渲对应镜头。
- [ ] 实现 ZakiVFX.registerMediaVideo(video,{startSec,endSec,loop:false})。预览随母带播放、暂停、跳转和变速。离屏逐帧导出等待全部活跃视频真正解码就绪，处理同帧重复 seek、区间首尾、超时、缺失素材。检查审片截图入口。80 ms 在 60fps 下接近 5 帧，不能作为帧准验收标准。
- [ ] 确定成片帧率策略。现有导出跟随母带且取整，60fps CG 素材不保证成片 60fps。保留旧项目默认，明确 30、60 与分数帧率处理。
- [ ] 基准记录 GPU 型号、分辨率、采样数、冷启动、热启动、编码及总耗时。建议草稿 4–8、常规 16、高质量 32–64 次采样。原规格中的 5 秒、10 秒是待测目标，不承诺所有机型达标。

预期接口示例，尚不可执行。

```sh
node input/metal-stage.mjs --check
node input/metal-stage.mjs --carrier glass-card --rig flip-reveal --material frosted-glass --texture work/card.png --duration 3 --fps 60 --width 1920 --height 1080 --samples 16 --bg "#0D0E12" --out output/assets/card.mp4
```

## 5. C 阶段｜完整载体库与独立风格，尚未开始

- [ ] 保留 glass-card，增加 iphone（换屏和配色）、macbook（转轴开合与 16:10 屏幕）、ai-chip（顶盖蚀刻与金属触点）、book-cover（书脊、纸纹、封面）。
- [ ] 保留 flip-reveal、float-tilt，增加 macro-pullback、orbit-hero、push-into-screen。各载体支持自动取景、贴图遮罩及横竖画幅。完善景深、运动模糊、色调映射和颗粒。
- [ ] 添加 metal-3d-keynote 内置风格。策划阶段先探测能力，在 2–4 个高光段按内容选载体。制作、审片、返工都能识别对应素材和降级方案。覆盖正式包资源、签名、缓存回收及不支持平台。

## 6. D 阶段｜两种风格协作，尚未开始

- [ ] 在指定绝对时间截取画布局部高清图，允许排除光标、标尺和讲者。记录区域、裁切、目标 UV 和时间。
- [ ] 将施工结果贴到玻璃卡或手机，再推入真实录屏，最后回到原画布。匹配交接帧的尺寸、位置、颜色和时间，避免闪黑、错帧、双重人物或重复音轨。保持两个独立预设可单独运行。

## 7. 交回 Codex 验证

交接前基线为 6 个文件 47 项针对性测试通过，应用与测试两套 TypeScript 检查通过，改动文件 Biome 通过。jsdom 模拟几何、Canvas 调用，音频测试覆盖事件、PCM 与参数。尚未真实导出、试听或做视觉验收。

```sh
npx vitest run electron/ai-edition/{vfx-cursor-swarm,vfx-sfx-offline,vfx-production,vfx-packaging-service}.test.ts src/lib/ai-edition/store/{cursorSwarmPreset,vfxStylePresets}.test.ts
npx tsc --noEmit
npx tsc -p tsconfig.test.json --noEmit
git diff --check
git status --short
```

每项新行为补同目录单测，运行相应文件和改动文件的 Biome。新增 Metal 测试单列，区分平台跳过与通过。不要为通过检查删减原断言。不要把检查过的代码当作实测完成。

请在本文末尾追加以下记录，保留原始交接基线，方便 Codex 逐项复核。

| 阶段/任务 | 已完成、部分完成、阻塞或待实测 | 文件及入口 | 验证命令与实际结果 | 剩余风险和复现步骤 |
|---|---|---|---|---|
| A | 待填写 | | | |
| B | 待填写 | | | |
| C | 待填写 | | | |
| D | 待填写 | | | |

最后列出相对交接基线新增或修改的文件，特别注明未跟踪文件、接口变化、运行时/版本迁移、尚未验证的假设。若在另一工作区开发，请同时交回包含新增文件的完整变更。Codex 后续按实际代码、测试与可复现证据复核。

---

## 8. Gemini 交付验收记录（2026-12-27）

> 保留上文原始交接基线不变。以下记录全部基于当前工作区实际代码、自动化测试与本机 Apple M4 实测结果；未操作桌面 UI、未做主观视觉对比或人耳试听的项目已明确标为“待实测”并附复现步骤。

| 阶段/任务 | 已完成、部分完成、阻塞或待实测 | 文件及入口 | 验证命令与实际结果 | 剩余风险和复现步骤 |
|---|---|---|---|---|
| A（A1/A2/A3 CursorSwarm） | 代码与自动化测试已完成；真实 1–3 分钟口播导出试听与视觉对比为**待实测** | `electron/ai-edition/vfx-cursor-swarm.js`、`electron/ai-edition/vfx-sfx-offline.ts`、`electron/ai-edition/vfx-draft.ts`、`electron/ai-edition/vfx-storyboard.ts`、`electron/ai-edition/vfx-scene-runtime.ts`、`electron/ai-edition/vfx-production.ts` | `npx vitest run electron/ai-edition/{vfx-cursor-swarm,vfx-sfx-offline,vfx-production,vfx-packaging-service,vfx-draft-runtime-freeze}.test.ts src/lib/ai-edition/store/{cursorSwarmPreset,vfxStylePresets}.test.ts` 通过（55 项测试全绿，含 3h→5min 共享区域对照、冲突诊断、嵌套母版多副本、贝塞尔钢笔、`start=0` 参考线入场、空格低音、whoosh/pop 与取消清理、`.zaki/scene-runtime.js` 版本冻结）。 | **待实测**：1–3 分钟横/竖屏真实中文口播的视觉排版、键盘/玻璃音主观听感及正式包 FFmpeg 滤镜实机导出。复现：选「Figma 多光标 · 无限画布施工」导入横/竖屏口播，预览测试暂停/静音/倍速/随机 seek 后导出 MP4 并抽帧比对。 |
| B（Metal 最小可用链路与视频同步） | 代码、原生编译、Apple M4 真实 GPU 渲染与自动化测试已完成；Electron 实机离屏多视频合成导出为**待实测** | `electron/ai-edition/native-engines/metal-stage/host/{render.mm,compile.sh}`、`core/{common,studio,surface,optics,post}.metal`、`carriers/carrier_glass_card.metal`、`cameras/rig.metal`、`electron/ai-edition/vfx-metal-stage.ts`、`electron/ai-edition/vfx-scene-runtime.ts`（`registerMediaVideo`、`resolveExportFps`）、`electron/ai-edition/vfx-packaging-service.ts` | 1) `vfx-metal-stage.test.ts` 通过（跨平台 `win32` 降级探针 + 路径/参数校验 + Apple M4 真实 GPU 探针、PNG 贴图、MP4 渲染、内容哈希缓存与 `input/metal-stage.mjs --check`）；2) 1080p 基准实测：GPU `Apple M4`，`1920×1080` 60fps 60 帧 16 采样，冷编译 `566ms`，GPU 渲染 + FFmpeg libx264 编码总耗时 `1350ms`，产出 `339,189` 字节 MP4；3) `vfx-cursor-swarm.test.ts` 覆盖 `registerMediaVideo` 与 `__zakiCheckMediaReady`，`vfx-sfx-offline.test.ts` 覆盖 `resolveExportFps`（30/60/29.97/59.94）。 | **待实测**：正式打包签名 helper 分发（当前开发态自动编译缓存至临时目录，正式包需在打包脚本预编译签名到 `native/metal-stage-render`）；带真实 `base-cut.mp4` + 附加 Metal 视频的 Electron 离屏逐帧导出帧准验证。透明输出当前 H.264 `yuv420p` 不支持 Alpha，首版采用不透明影棚背景。 |
| C（完整载体库与 `metal-3d-keynote` 风格） | 代码、全部 5 载体 GPU 着色器编译验证与单测已完成；5 载体主观视觉质检为**待实测** | `electron/ai-edition/native-engines/metal-stage/carriers/{carrier_glass_card,carrier_iphone,carrier_macbook,carrier_ai_chip,carrier_book_cover}.metal`、`cameras/rig.metal`、`src/lib/ai-edition/store/vfxStylePresets.ts`、`electron/ai-edition/vfx-direction.ts`、`src/lib/ai-edition/store/metal3dPreset.test.ts` | 1) 5 个载体（`glass-card`、`iphone`、`macbook`、`ai-chip`、`book-cover`）全部在 Apple M4 GPU 上实测通过着色器编译并完整输出 `320×180×4 = 230,400` 字节帧数据；2) `metal3dPreset.test.ts` 与 `cursorSwarmPreset.test.ts` 验证增量迁移及两套内置预设独立运行。 | **待实测**：5 载体与 5 运镜在真实产品贴图下的构图/光影/横竖屏视觉观感，以及不支持 Metal 平台上的 CSS/WebGL 降级实机验收。复现：运行 `node input/metal-stage.mjs --carrier <name> --rig <rig> --texture work/tex.png --duration 3 --fps 60 --out output/assets/test.mp4` 并用播放器抽帧检查。 |
| D（画布与 3D 载体双风格衔接） | 代码与逻辑单测已完成；真实画布截取贴图→3D→录屏→回画布整片视觉验收为**待实测** | `electron/ai-edition/vfx-cursor-swarm.js`（`setCaptureMode`、`getZoneBounds`、`getCameraAt`、`__zakiSetSwarmCaptureMode`）、`electron/ai-edition/vfx-scene-runtime.ts`（`captureCanvasRegionToPng`、`ZakiVFX.createTransitionBridge`） | `vfx-cursor-swarm.test.ts` 覆盖：1) `setCaptureMode({ excludeCursors, excludeRulers })` 隐藏光标与标尺；2) `createTransitionBridge` 全程交接帧总不透明度 `>= 0.99`（无闪黑）、3D/demo 期间隐藏讲者（无双重人物）、3D 视频自动静音注册（无重复音轨）、返回原画布后状态完整恢复。 | **待实测**：在 Electron 真实页面中执行 `captureCanvasRegionToPng` 截取画布区域 PNG 传入 Metal 渲染，并核对首尾交接帧颜色/尺度像素对齐。 |

### 全量门禁验证结果（2026-12-27）
- `npx biome check --write <16 个改动/新增 TS/JS 文件>`：通过（0 errors）。
- `npx vitest run electron/ai-edition/{vfx-cursor-swarm,vfx-sfx-offline,vfx-production,vfx-packaging-service,vfx-draft-runtime-freeze,vfx-metal-stage}.test.ts src/lib/ai-edition/store/{cursorSwarmPreset,metal3dPreset,vfxStylePresets}.test.ts`：**9 个测试文件、60 项测试全部通过**（`862ms`）。
- `npx tsc --noEmit`：通过（0 errors）。
- `npx tsc -p tsconfig.test.json --noEmit`：通过（0 errors）。
- `git diff --check`：通过（0 issues）。

### 相对交接基线的新增与修改文件清单

**已跟踪修改文件（`git status` 标记 `M`）**：
- `electron/ai-edition/vfx-direction.ts`：新增 `input/metal-stage.mjs` 相关阶段（`plan`/`build`/`review`/`repair`）提示词引导。
- `electron/ai-edition/vfx-draft.ts`：`seal()` 冻结复制 `input/scene-runtime.js` 至版本 `.zaki/scene-runtime.js`，新增 `resolveFrozenRuntimePath()`，兼容旧版 `../../input/scene-runtime.js` 归档与分支/回滚。
- `electron/ai-edition/vfx-packaging-service.ts`：`runPackagingTurn` 下发只读沙盒工具 `input/metal-stage.mjs`。
- `electron/ai-edition/vfx-production.ts`：审片期采集 `__zakiCollectSwarmDiagnostics()` 写入 `inspection.json` `warnings` 供 AI 修复。
- `electron/ai-edition/vfx-scene-runtime.ts`：新增 `sfx.stopAll()` 尾音清理、`ZakiVFX.registerMediaVideo`、导出精确等待附加视频解码与 `__zakiCheckMediaReady`、`resolveExportFps`（30/60/NTSC 分数帧率）、`captureCanvasRegionToPng`、`ZakiVFX.createTransitionBridge`，以及导出时加载 `.zaki/scene-runtime.js` 冻结运行时重定向。
- `electron/ai-edition/vfx-storyboard.ts`：`beatSchema` 新增可选 `zoneId`、`targetId`（向后兼容）。
- `src/lib/ai-edition/store/vfxStylePresets.ts`：新增内置预设 `metal-3d-keynote`（增量迁移无损保留自定义预设与删除状态）。

**相对交接基线新增的未跟踪文件（`git status` 标记 `??`）**：
- `electron/ai-edition/native-engines/metal-stage/host/render.mm`（独立编写的 ObjC++ Metal 宿主，无未授权代码搬运）
- `electron/ai-edition/native-engines/metal-stage/host/compile.sh`
- `electron/ai-edition/native-engines/metal-stage/core/{common,studio,surface,optics,post}.metal`
- `electron/ai-edition/native-engines/metal-stage/carriers/{carrier_glass_card,carrier_iphone,carrier_macbook,carrier_ai_chip,carrier_book_cover}.metal`
- `electron/ai-edition/native-engines/metal-stage/cameras/rig.metal`
- `electron/ai-edition/vfx-metal-stage.ts`（Metal 探针、路径/参数安全校验、内容哈希缓存、PNG 贴图管线与 `input/metal-stage.mjs` 生成器）
- `electron/ai-edition/vfx-metal-stage.test.ts`（单列 Metal 测试，区分平台跳过与 Apple Silicon 实机验证）
- `electron/ai-edition/vfx-draft-runtime-freeze.test.ts`（历史运行时版本冻结、分支恢复、回滚与旧归档兼容测试）
- `src/lib/ai-edition/store/metal3dPreset.test.ts`（`metal-3d-keynote` 预设迁移与双风格独立运行测试）

**原有未跟踪文件（在交接基线上继续增强）**：
- `electron/ai-edition/vfx-cursor-swarm.js`、`electron/ai-edition/vfx-cursor-swarm.test.ts`、`electron/ai-edition/vfx-sfx-offline.ts`、`electron/ai-edition/vfx-sfx-offline.test.ts`、`src/lib/ai-edition/store/cursorSwarmPreset.test.ts`、`technical-documentation/engineering/vibe-motion-gemini-handoff.md`。

**接口变化与迁移说明**：
- 所有新增 API（`stage.getDiagnostics`、`stage.setCaptureMode`、`stage.getZoneBounds`、`stage.getCameraAt`、`ZakiVFX.registerMediaVideo`、`ZakiVFX.createTransitionBridge`、`resolveExportFps`、`captureCanvasRegionToPng`、`resolveFrozenRuntimePath`、`beat.zoneId/targetId`）均向后兼容，未破坏已有调用约定。
- `src/lib/ai-edition/store/cursorSwarmPreset.test.ts` 同步更新增量下发断言以包含新增内置预设 `metal-3d-keynote`（未删减原断言语义）。

