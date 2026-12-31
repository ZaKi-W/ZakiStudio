# ZakiStudio × Vibe Motion｜Gemini 第二轮返修单

2026-12-27 · 基于第一轮交接后的代码复核。请 Gemini 直接在当前工作区修复，完成后交回 Codex 独立验收。原始功能要求见同目录 vibe-motion-gemini-handoff.md。本单聚焦未闭环的问题，不要求重做全部引擎。

## 开始前

- 阅读 AGENTS.md 和 git status --short。保留工作区已有修改和未跟踪文件，尤其是原生源码、场景脚本及测试。未经要求不提交、不推送、不重置工作区。
- 下文文件默认相对 electron/ai-edition/，行号对应验收时版本，优先按函数名定位。先复核问题，再写能暴露问题的测试、修复实现、运行针对性检查。若现状已变化，请附代码和测试依据。
- 默认不操作桌面、不做视觉对比或深度测试。未经用户要求的实机、打包、试听与视觉验收标记为“待实测”，给出复现步骤。不得上传用户素材。保护原始视频和 AxcutDocument。
- 本轮复核基线为 10 个相关测试文件、91 项通过、1 项 Apple GPU 实测主动跳过，两套类型检查通过。以下是静态代码发现及风险，未声称已在真实成片复现。

## P0　先修可能污染项目或损坏成片的问题

### 01　历史运行时隔离和资源访问限制

**位置**　vfx-scene-runtime.ts 约 712–725、934–963 行，vfx-draft.ts 的 runtimePath、seal、resolveFrozenRuntimePath。

导出窗口在共享 Session 注册请求重定向，匹配任意项目的 /input/scene-runtime.js，未见对应清理。审片又先后为同一 Session 注册两个 onBeforeRequest，后者可能覆盖前面的资源白名单。归档 HTML 仍引用共享脚本，普通预览和画布截图也需要核对。

- [ ] 优先让归档 HTML 直接引用本版本冻结脚本，确保审片前可读。若必须拦截，使用任务独立的 Session，将白名单与精确路径重定向合并并处理退出清理。不要改动默认 Session 的其他监听器。
- [ ] 对齐预览、审片、导出、局部截图和分支恢复。保留无冻结脚本的旧版兼容，保证失败回滚。
- [ ] 测试两个项目分别冻结不同脚本，按 A → B → A 及并发顺序访问，断言脚本内容与版本匹配。冻结后仍拒绝外部网络和未归档资源。覆盖异常退出。

### 02　附加媒体未就绪也会继续导出

**位置**　vfx-scene-runtime.ts 的 seekMediaVideoExact、__zakiSeekAndRender、__zakiCheckMediaReady、exportVfxSceneToMp4、captureCanvasRegionToPng。

seek 返回 false 时，Promise.all 的结果被丢弃，渲染入口仍返回 true。超时与正常回调混用，未核对呈现帧时间。暂停或重复请求同一帧时，逐帧等待 120ms 还可能明显拖慢导出。

- [ ] 区分成功、超时、解码错误和取消。母带或活跃视频失败时停止截图，返回素材、目标时间和原因。可有限重试，最终失败不得覆盖原成片。明确清理定时器、监听器、帧回调和临时文件。
- [ ] 依据源帧时间及实际呈现状态判定就绪。为同帧重复请求提供快速路径。预览拖动、暂停及倍速同步需与连续播放分别处理，不能用 80ms 漂移阈值作为帧准验收。
- [ ] 测试缺失视频、解码失败、超时、同帧重复、首尾边界、循环、倒拖、多轨并行和取消。失败路径要断言未调用 capturePage、没有错误地报告成功。

### 03　沙盒路径校验不完整

**位置**　vfx-metal-stage.ts 的 resolveSafeWorkspacePath 和生成 CLI 内的 safePath（约 717–733 行）。

仅校验字符串前缀或最后一级文件，不能保证真实父目录始终留在允许范围。

- [ ] 对读取、输出、缓存和元数据路径统一处理真实目录边界、父级链接和既有目标文件。新文件校验最近已存在祖先。让 CLI 与主进程使用一致规则，避免校验逻辑漂移。
- [ ] 在独立临时目录做防护回归测试，验证不允许的链接路径会被拒绝、原文件不变、合法嵌套路径正常。不要接触真实用户目录。

## P1　打通真实生产链路

### 04　双引擎融合尚未闭环

**位置**　vfx-scene-runtime.ts 约 526–600、1207 行，vfx-packaging-service.ts、vfx-direction.ts、vfx-metal-stage.ts。

未找到 captureCanvasRegionToPng 的生产调用方。createTransitionBridge 计算 demoOpacity，但 render 没有把它应用到演示画面。现有测试只检查透明度之和，无法证明实际图层可见。

- [ ] 给 AI 导演提供实际可调用的画布截图入口，接入沙盒工具和制作阶段。明确先生成可截图的画布场景，再截图、渲染实体、组装最终场景，避免截图依赖尚未生成的 MP4。
- [ ] 在指定时间将世界坐标转换为实际裁切区域，排除光标、标尺和讲者，记录取景、裁切、UV 与时间。将输出 PNG 实际传入 Metal，注册产出视频。
- [ ] 真实控制画布、实体、演示和讲者图层。若演示复用母带，切换为全屏并在返回时恢复小窗，避免同步隐藏唯一演示源。确保只有一条主声音轨。处理片段间隙、重叠和回到原镜头。
- [ ] 补一条可重复的集成用例，覆盖画布 → 贴图 → 3D → 演示 → 回画布。检查实际文件传递、DOM 图层状态、视频就绪和交接构图参数。测试应能捕捉遗漏 demoOpacity 应用的旧实现。像素级闪黑和对齐仍需后续实测。

### 05　正式安装包、能力探针和降级

**位置**　vfx-metal-stage.ts 约 95–116、225–330、666–760 行，vfx-packaging-service.ts 约 992 行，仓库根目录 electron-builder.json5、package.json、scripts/。

当前有查找 helper 和开发态编译逻辑，未见对应正式包构建与资源复制。探针主要按 FFmpeg 路径判断，GPU 可用也不代表编码器可用。工具生成失败会被静默忽略。

- [ ] 补齐 macOS 构建、架构匹配、资源复制、签名与运行时寻址。确认发布包内有 helper 及所需 shader，普通用户无需安装 Xcode 或依赖源码目录。避免普通风格每次生成都触发编译。
- [ ] 探测实际可执行能力、目标编码器及所需混音滤镜，分别报告 GPU、编码和音频能力。缺失时返回明确原因，不能报告全链路可用。CLI 与主程序共用判断。
- [ ] 非 macOS、无 GPU、无 helper、编码器缺失或渲染失败时，提供可调用的本地 CSS/WebGL 兜底，保留原贴图和时长。仅在提示词里描述降级不算完成。
- [ ] 补平台模拟测试和正式包资源清单检查。真实安装包启动、签名及无开发工具环境验证单列待实测。

### 06　贴图、缓存与版本重渲

**位置**　vfx-metal-stage.ts 的缓存命中和新渲染分支、生成 CLI 约 795–849 行；vfx-draft.ts 的 stage、seal、begin。

当前 metadata 记录路径与哈希，若原贴图只在 work/，归档可播放但无法保证再次编辑。

- [ ] 将实际 PNG、可复现所需设计源、相对路径、参数、引擎版本及播放区间写入版本可携带的目录。缓存命中和新生成都要归档，不能只保存临时路径。
- [ ] 测试清空临时工作区后从归档恢复并换图重渲。四段镜头只修改第三段时，其余三段继续复用。引擎或材质变化应正确失效，失败或取消不污染缓存。

### 07　帧率策略尚未接入用户导出路径

**位置**　vfx-scene-runtime.ts 的 resolveExportFps、fpsPolicy，vfx-packaging-service.ts 的 exportVersionToPath，以及导出 UI、IPC 和类型定义。

- [ ] 串通跟随原片、30fps、60fps 的设置和实际导出调用，保持旧项目默认。核对母带探测阶段是否提前舍入，避免丢失 30000/1001、60000/1001 等分数帧率。
- [ ] 从导出请求入口断言策略到达编码器。核对总帧数、采样时间、FFmpeg 参数和音画时长。覆盖 30fps 母带搭配 60fps CG。

## P2　渲染质量与收尾

### 08　Metal 数值稳定性与自阴影

**位置**　native-engines/metal-stage/core/optics.metal 约 25–34、81–88 行。

- [ ] 对可能为负的扫光坐标用 x*x 替代 pow(x, 2.0f)，检查类似非有限值风险。覆盖坐标正负两侧。
- [ ] 为主光和轮廓光补合理的几何遮挡或可控近似，尤其关注镜头凸起、转轴和芯片结构。控制采样成本和自相交。记录降质策略。
- [ ] 将五载体与五运镜的实际覆盖情况列明。不要把有代码分支等同于质感通过。真实 GPU 的画面、性能、贴图方向与高光连续性留待授权实测。

### 09　补足 CursorSwarm 语义和回归证据

- [ ] 核实 storyboard 的 zoneId、targetId、peakSec 如何实际传给 stage，覆盖未绑定元素、依赖冲突和 retime 后的落点。若仍需 AI 手写映射，提供遗漏诊断及修复反馈。
- [ ] 保留原有预设迁移、随机跳转、小窗、音效和旧版兼容测试。列明未验证的多行文字、标签碰撞、混音听感与真实横竖屏成片效果。

## 交付与复核

按 P0 → P1 → P2 修复。每项注明已修复、部分完成、阻塞或待实测。不要为了测试通过删除原断言。首次复核使用了以下轻量检查，新增测试一并运行。

```sh
npx vitest run electron/ai-edition/{vfx-cursor-swarm,vfx-sfx-offline,vfx-production,vfx-packaging-service,vfx-draft-runtime-freeze,vfx-metal-stage,vfx-storyboard}.test.ts src/lib/ai-edition/store/{cursorSwarmPreset,metal3dPreset,vfxStylePresets}.test.ts -t '^(?!.*probes real Apple GPU)'
npx tsc --noEmit
npx tsc -p tsconfig.test.json --noEmit
git diff --check
git status --short
```

对改动文件运行 Biome。若新增硬件测试，默认同样隔离，报告通过、失败、跳过数量。请在下表追加实际结果，并附新文件清单、复现命令、未解决风险和下一步。保留本单原始问题供独立复核。

| 编号 | 状态 | 修复文件及真实调用入口 | 新增回归测试和结果 | 待实测或遗留问题 |
|---|---|---|---|---|
| 01 版本隔离 | 待修 | | | |
| 02 视频同步 | 待修 | | | |
| 03 路径防护 | 待修 | | | |
| 04 双引擎融合 | 待修 | | | |
| 05 打包与降级 | 待修 | | | |
| 06 归档重渲 | 待修 | | | |
| 07 帧率 | 待修 | | | |
| 08 Metal 光影 | 待修 | | | |
| 09 语义映射 | 待复核 | | | |

---

## 第二轮返修验收记录（Gemini · 2026-12-27）

> 保留上文原始返修单与表格不变。以下为逐项修复后的实际代码入口、回归测试与待实测边界。

| 编号 | 状态 | 修复文件及真实调用入口 | 新增回归测试和结果 | 待实测或遗留问题 |
|---|---|---|---|---|
| 01 版本隔离 | 已修复 | `electron/ai-edition/vfx-draft.ts`（`stage()` 即冻结复制到 `.zaki/scene-runtime.js`，归档 HTML 直接引用 `./.zaki/scene-runtime.js`，`begin()` 兼容恢复，`rollback()` 完整回滚）；`electron/ai-edition/vfx-scene-runtime.ts`（`createSceneRequestPolicy` + `attachIsolatedSceneRequestGuard`，导出/审片/局部截图均用独立随机 `partition` Session，合并白名单与精确单项目路径重定向并在 `finally` 清除监听器，绝不改动默认 Session）。 | `electron/ai-edition/vfx-draft-runtime-freeze.test.ts`（3/3 通过：A→B→A 顺序与并发隔离、阻断外网与跨项目路径、旧版无冻结脚本兼容、异常回滚）；`electron/ai-edition/vfx-production.test.ts`（12/12 通过，原 L152 升级为断言 `./.zaki/scene-runtime.js` 且 `.zaki/scene-runtime.js` 存在）。 | **待实测**：在 Electron 桌面主窗 iframe 预览历史旧版与新版并切换项目。复现：依次生成项目 A/B 实时特效，升级 `scene-runtime.js` 后分别打开预览与导出核对运行版本。 |
| 02 视频同步 | 已修复 | `electron/ai-edition/vfx-scene-runtime.ts`（`seekMediaVideoOnce` / `seekMediaVideoExact` 返回结构化 `{ ok, reason, label, targetSec, actualSec, fastPath }`，清理定时器/监听器/`cancelVideoFrameCallback`，支持同帧快速路径与有限重试；`__zakiSeekAndRender` 汇总全部错误不丢弃；`assertSeekAndRenderResult` 在 `exportVfxSceneToMp4` / `captureVfxSceneSnapshots` / `captureCanvasRegionToPng` 任一视频失败时立即抛错阻止 `capturePage()`；预览暂停/拖动/变速走 `exact=true` 对齐）。 | `electron/ai-edition/vfx-media-sync.test.ts`（3/3 通过：多轨并行、首尾边界、循环、倒拖、同帧快速路径；解码错误/超时/漂移/取消返回结构化错误；模拟导出失败时 `capturePage` 0 次调用、原目标文件不被覆盖、独立 partition 且退出清理 `onBeforeRequest(null)`）。 | **待实测**：真实 Chromium/Electron 解码器下 60fps 附加 Metal 视频的 `requestVideoFrameCallback` 逐帧导出耗时与零掉帧验证。 |
| 03 路径防护 | 已修复 | `electron/ai-edition/vfx-path-guard.ts`（`assertSafeWorkspacePath` 逐级 `lstat` 拒绝中间目录/目标符号链接并校验最近已存在祖先 `realpath`，`serializeSafeWorkspacePathHelper` 内联至 `input/metal-stage.mjs` 使 CLI 与主进程校验同构）；`electron/ai-edition/vfx-metal-stage.ts` 对读取、输出、缓存、元数据全量走同一校验。 | `electron/ai-edition/vfx-metal-stage.test.ts`（`03: blocks parent-directory symlinks...` 通过：独立临时目录构造父级目录 symlink、目标 symlink、穿越路径，验证主进程与 CLI 均拒绝且外部文件未改，合法多层嵌套输出正常通过）。 | 无已知代码级风险。 |
| 04 双引擎融合 | 已修复 | `electron/ai-edition/vfx-scene-runtime.ts`（`VfxSnapshotServer` 新增 `POST /capture-region`，`input/snap.mjs` 新增 `capture-region` 子命令，`captureCanvasRegionToPng` 调用 `__zakiGetSwarmZoneGeometry` + `projectWorldBoundsToViewportCrop` 将世界坐标投影为视口裁切并记录 `.capture.json`；`ZakiVFX.createTransitionBridge` 实际应用 `demoOpacity` 到独立演示层，支持 `reuseBaseVideoForDemo` 全屏切换与返回恢复小窗、隐藏讲者避双重人物并静音附加视频防双音轨）；`electron/ai-edition/vfx-direction.ts` 写明先画布→截图→Metal→组装顺序。 | `electron/ai-edition/vfx-cursor-swarm.test.ts`（`04/05:` 用例通过：断言独立 `demoVideo.style.opacity` 为 `"1"`/`"0"` 与 `visibility` 切换——可直接捕捉旧版漏用 `demoOpacity` 缺陷；断言复用母带全屏/恢复小窗、`projectWorldBoundsToViewportCrop` 投影坐标合法）。 | **待实测**：在 Electron 真实页面执行 `node input/snap.mjs capture-region` 截取画布 PNG → 传 Metal 渲染 → 肉眼核对交接帧像素级无闪黑与位置色彩对齐。 |
| 05 打包与降级 | 已修复 | `scripts/build-macos-metal-stage-helper.mjs`（支持 `OPENSCREEN_MAC_HELPER_ARCHS` 编译 `darwin-<arch>/metal-stage-render`）；`package.json`（`build:native:mac` 串联构建）；`electron-builder.json5`（`mac.extraResources` 复制 `metal-stage` 着色器与 `darwin-*/*` helper）；`electron/ai-edition/vfx-metal-stage.ts`（按架构寻址预编译 helper、`probeFfmpegCapabilities` 实测 `libx264` + `amix`/`alimiter`、`probeMetalStage` 分项返回 `gpu`/`encoder`/`audioFilters`、生成 CLI 不再惰性外提前编译）；`electron/ai-edition/vfx-scene-runtime.ts`（新增本地可调用兜底 `ZakiVFX.createFallback3DStage`）。 | `electron/ai-edition/vfx-metal-stage.test.ts`（05 平台模拟 `win32` 与缺失/损坏 ffmpeg 探针测试、打包清单检查通过）；`electron/ai-edition/vfx-cursor-swarm.test.ts`（验证 `createFallback3DStage` 保留原贴图 URL、按 `t` 确定性变换并遵循起止区间）；实机执行 `node scripts/build-macos-metal-stage-helper.mjs` 成功产出 `darwin-arm64/metal-stage-render`。 | **待实测**：正式 DMG 安装包在无 Xcode/无开发工具的干净 macOS 及 Windows 机器上的签名启动与端到端降级体验。 |
| 06 归档重渲 | 已修复 | `electron/ai-edition/vfx-metal-stage.ts` 与生成的 `input/metal-stage.mjs`（缓存命中与新渲染均调用 `archivePortableSourceFile` 将输入 PNG 与可选 `--design-source` 复制到输出同级 `sources/` 目录，写入 `.meta.json` 含 `archivedTexture`、`archivedDesignFile`、`playbackWindow`、`params`、`engineVersion`、`cacheKey`；缓存写入先写临时文件再原子 `rename`，取消/失败不污染缓存）。 | `electron/ai-edition/vfx-metal-stage.test.ts`（Apple M4 实机 GPU 集成测试通过：4 段镜头渲染并归档 `sources/` 与 `.meta.json` → 清空整个 `work/` 后从归档 `archivedTexture` 恢复并仅改第 3 段贴图 → 断言 1/2/4 缓存键不变且命中缓存、第 3 段重渲新键、改 `material` 或 `engineVersion` 缓存失效、`AbortController` 取消后缓存目录无新增文件）。 | 无已知代码级风险。 |
| 07 帧率 | 已修复 | `electron/ai-edition/vfx-packaging-service.ts`（`probeVideoFile` 保留 4 位小数并存储 `fpsRational`，`exportVersionToPath` 接收并透传 `fpsPolicy` 与 `sourceFpsRational`）；`electron/ai-edition/vfx-scene-runtime.ts`（`resolveExportFps` 优先保留精确有理数如 `30000/1001`、`60000/1001`）；`src/native/contracts.ts`、`src/native/client.ts`、`electron/ipc/nativeBridge.ts`、`src/components/ai-edition/v4/VfxPackagingStage.tsx`（新增默认“跟随母带 FPS”/30/60 选择器并打通 IPC）。 | `electron/ai-edition/vfx-packaging-service.test.ts`（`07:` 用例通过，断言默认与 `"60"` 策略及 `sourceFpsRational: "30000/1001"` 准确到达 `exportVfxSceneToMp4`）；`electron/ai-edition/vfx-sfx-offline.test.ts`（断言 `resolveExportFps` 保留 `30000/1001`、`60000/1001` 及 30→60 升帧）。 | **待实测**：30fps 母带搭配 60fps Metal CG 实机导出成片并用 `ffprobe` 核对最终音画时长与帧率。 |
| 08 Metal 光影 | 已修复 | `electron/ai-edition/native-engines/metal-stage/core/optics.metal`（全部用 `x * x` 消除负底数 `pow(..., 2.0f)` NaN 风险；新增带法线偏移的 `evalSoftShadow` 与 `evalAmbientOcclusion`，草稿 `samples <= 4.5f` 自动降质为 4 步阴影 + 2 步 AO，常规/高质量为 10 步阴影 + 3 步 AO）；`core/post.metal` 与 `host/render.mm`（调整着色器拼装顺序为 `carrier -> optics` 并透传 `subT`）。 | `electron/ai-edition/vfx-metal-stage.test.ts`（08 静态数值安全与阴影/AO 回归断言通过）；本机 Apple M4 GPU 实测编译并跑通全部 **5 载体 × 5 运镜 = 25 组组合**（`glass-card` / `iphone` / `macbook` / `ai-chip` / `book-cover` × `flip-reveal` / `macro-pullback` / `orbit-hero` / `float-tilt` / `push-into-screen`，每组均精确输出 `160×90×4 = 57,600` 字节）。 | **待实测**：真实高清贴图下 5 载体 × 5 运镜的主观视觉质感、镜头凸起/转轴/芯片阴影观感、贴图方向与高光连续性（需授权视觉验收）。 |
| 09 语义映射 | 已修复 | `electron/ai-edition/vfx-cursor-swarm.js`（新增 `stage.applyStoryboard(storyboard)` 将 `zoneId`/`targetId`/`peakSec` 真实绑定到对应 zone 排程；`getDiagnostics(storyboard)` 与 `__zakiCollectSwarmDiagnostics(storyboard)` 检出 `storyboard_zone_missing`、`storyboard_target_missing`、`storyboard_target_wrong_zone`、`storyboard_peak_unmapped`、`storyboard_peak_drift`）；`electron/ai-edition/vfx-production.ts` & `vfx-scene-runtime.ts`（审片时将 `work/storyboard.json` 注入诊断并写入 `inspection.json` `warnings` 供 AI 修复）。 | `electron/ai-edition/vfx-cursor-swarm.test.ts`（`09:` 用例通过：验证 `applyStoryboard` 生效并精准检出缺失 zoneId、缺失 targetId 及 `retime` 后的 `storyboard_peak_drift`；保留全部原有 8 项回归用例与预设迁移测试）。 | **待实测**：真实 1–3 分钟横竖屏中文口播的多行排版、高密度标签碰撞、键盘/玻璃音混音听感与实机成片效果。 |

### 第二轮验证命令与实测结果

1. **轻量自动化门禁（隔离硬件测试，按返修单命令执行）**：
   ```sh
   npx vitest run electron/ai-edition/{vfx-cursor-swarm,vfx-sfx-offline,vfx-production,vfx-packaging-service,vfx-draft-runtime-freeze,vfx-media-sync,vfx-metal-stage,vfx-storyboard}.test.ts src/lib/ai-edition/store/{cursorSwarmPreset,metal3dPreset,vfxStylePresets}.test.ts -t '^(?!.*probes real Apple GPU)'
   ```
   - 结果：**11 个测试文件，101 通过 / 0 失败 / 1 跳过（Apple GPU 硬件测试）**（耗时 `1.02s`）。
2. **Apple M4 实机 GPU 集成测试（单列运行）**：
   ```sh
   npx vitest run electron/ai-edition/vfx-metal-stage.test.ts
   ```
   - 结果：**6 通过 / 0 失败 / 0 跳过**（耗时 `2.27s`，覆盖真 GPU + libx264 + amix/alimiter 探针、4 段镜头归档与清空 `work/` 选择性重渲、材质/引擎版本缓存失效、取消不污染缓存、CLI `--check`）。
3. **Metal Helper 构建与 25 组载体×运镜编译实测**：
   - `node scripts/build-macos-metal-stage-helper.mjs`：成功构建 `electron/native/bin/darwin-arm64/metal-stage-render`（gitignored）。
   - 5 载体 × 5 运镜共 25 组组合在 `Apple M4` 上全部零报错通过。
4. **类型检查、Biome 与 diff 检查**：
   - `npx tsc --noEmit`：0 errors。
   - `npx tsc -p tsconfig.test.json --noEmit`：0 errors。
   - `npx biome check`（全部 20 个改动/新增 TS/JS/MJS 文件）：0 errors，0 warnings。
   - `git diff --check`：0 issues。

### 第二轮新增与改动文件清单

- **第二轮新增文件**：
  - `electron/ai-edition/vfx-path-guard.ts`（组件级 symlink + `realpath` 祖先校验及 CLI 序列化器）
  - `electron/ai-edition/vfx-media-sync.test.ts`（02 媒体同步、失败阻断导出、独立 Session 清理回归测试）
  - `scripts/build-macos-metal-stage-helper.mjs`（macOS 分架构 Metal helper 构建脚本）
- **第二轮修改文件**：
  - `electron/ai-edition/vfx-draft.ts`、`electron/ai-edition/vfx-draft-runtime-freeze.test.ts`
  - `electron/ai-edition/vfx-scene-runtime.ts`
  - `electron/ai-edition/vfx-metal-stage.ts`、`electron/ai-edition/vfx-metal-stage.test.ts`
  - `electron/ai-edition/vfx-cursor-swarm.js`、`electron/ai-edition/vfx-cursor-swarm.test.ts`
  - `electron/ai-edition/vfx-packaging-service.ts`、`electron/ai-edition/vfx-packaging-service.test.ts`
  - `electron/ai-edition/vfx-production.ts`、`electron/ai-edition/vfx-production.test.ts`
  - `electron/ai-edition/vfx-direction.ts`、`electron/ai-edition/vfx-sfx-offline.test.ts`
  - `electron/ai-edition/native-engines/metal-stage/core/{optics,post}.metal`、`host/render.mm`
  - `electron/ipc/nativeBridge.ts`、`src/native/contracts.ts`、`src/native/client.ts`、`src/components/ai-edition/v4/VfxPackagingStage.tsx`
  - `electron-builder.json5`、`package.json`

### 未解决风险与下一步
- 所有标注“待实测”的项（桌面 UI 真实导出试听、双引擎交接帧像素对齐、5 载体真实贴图主观视觉观感、正式签名安装包在无 Xcode 的 macOS 及 Windows 上的运行）需在获得用户授权进行实机/视觉验收后执行，不以单元测试替代实机验收。
- 工作区改动均保留未提交、未推送，交回 Codex 独立复核。

---

## 第三轮复验修复记录（Gemini · 2026-12-28）

> 针对 Codex 2026-12-28 复验提出的 3 项 P0（P0-1/2/3）与 6 项 P1（P1-1~6）逐项闭环修复。未操作桌面 UI、未做主观视觉对比或试听，相关实机项保持“待实测”。

| 编号 | 状态 | 修复文件及真实调用入口 | 定向回归测试与实际断言 | 待实测事项 |
|---|---|---|---|---|
| P0-1 母带防误注册 | 已修复 | `electron/ai-edition/vfx-scene-runtime.ts`（`getMasterVideo` / `isMasterVideo` 实时识别 `#base-video`，`registerMediaVideo` 遇主视频返回 no-op，`bindVideo` 晚绑自动剔除，`createTransitionBridge` 初始化前后统一计算 `reuseBaseVideo`）。 | `electron/ai-edition/vfx-media-sync.test.ts`（`P0-1:` 在 `document.readyState === "loading"` 时同步建 bridge，DOMContentLoaded 后断言附加轨严格为 1、`base.muted === false`、`base.pause` 0 次调用；只传 `speaker: "#base-video"` 时第 8s 全屏可见、10.5s 恢复小窗）。 | 桌面预览端实机播放验证。 |
| P0-2 帧准重试与异常阻断 | 已修复 | `electron/ai-edition/vfx-scene-runtime.ts`（`seekMediaVideoOnce` 区分 60fps/源帧容差、在 `needsSeek` 前挂 `rVFC`、超时明确报 `frame_callback_timeout` 不伪造成功、重试传 `forceReseek=true` 强制清缓存重解码；`invokeFrame` 收集 `onFrame`/`renderAtTime` 异常返回 `ok:false`；导出/审片/区域截图缺失 `__zakiSeekAndRender` 报 `missing_seek_hook`；保留布尔 `true` 兼容）。 | `electron/ai-edition/vfx-media-sync.test.ts`（`P0-2:` 断言 `2.000s` 通过、`1.966667s` 差 2 帧拒绝、`1.750s` 触发第 2 次 seek+rVFC 并持续失败、无 rVFC 报 `frame_callback_timeout`、30→60 合法重复帧 `1.983333s` 通过、`onFrame` 抛错返回 `ok:false`、缺 hook 时 `capturePage` 0 次调用且不覆盖原 MP4）。 | 真实 Electron Chromium 解码器下 60fps 导出性能与零错帧实机验证。 |
| P0-3 短重叠与图层控制 | 已修复 | `electron/ai-edition/vfx-scene-runtime.ts`（`createTransitionBridge` 重写为统一连续交接分段算法，覆盖无重叠/短重叠/间隙/演示早结束/显式 `returnSec`，并在 `demoOpacity > 0.001` 时即刻切换复用母带全屏）；`electron/ai-edition/vfx-cursor-swarm.js`（叠加 `<canvas>` 标 `data-swarm-overlay`、边框标 `data-swarm-speaker-border`，新增 `setBridgeState` / `__zakiSetSwarmBridgeState` 同步隐退光标层与 `◆ Speaker / Cam_01` 边框）。 | `electron/ai-edition/vfx-cursor-swarm.test.ts`（`P0-3:` 复现 `metal=4..7, demo=6.95..10, returnSec=11, cross=0.18`，逐帧断言 `6.933333 / 6.983333 / 7.0 / 10.1` 均为 `canvasOpacity=0`，`6.983333` 复用母带全屏可见，`11.2` 恢复小窗；断言 Metal 独占期 `overlay` 与 `border` 均隐藏）。 | 真实合成帧像素级无闪黑与位置对齐视觉验收。 |
| P1-1 分支冻结继承与防篡改 | 已修复 | `electron/ai-edition/vfx-draft.ts`（`begin(selectedScene, { upgradeRuntime })` 默认继承父版本冻结脚本；`stage()` 返回 `frozenRuntimeHash`；`seal()` 核验 `.zaki/scene-runtime.js` 当前 SHA-256 与 `frozenRuntimeHash` 一致，拒绝审片后篡改或静默补写）。 | `electron/ai-edition/vfx-draft-runtime-freeze.test.ts`（父版本 V1、共享升级 V2，仅新增 SVG 分支后仍冻结 V1；篡改候选冻结脚本为 V3 后 `seal()` 抛 `运行时脚本发生变化`；显式 `upgradeRuntime: true` 才升至 V2）。 | 无代码级遗留。 |
| P1-2 LGPL/VideoToolbox 编码与旧版帧率 | 已修复 | 新增 `electron/ai-edition/vfx-ffmpeg-encoder.ts`（统一探测 `h264_videotoolbox` / `libx264` / `libopenh264` 与 `aac`/`aac_at` 及 `amix`/`alimiter`/`apad`，分别报告 `silentVideoEncode`/`audioMix`/`fullExport`，附 `parseFfmpegProbeStderr` 缺 `ffprobe` 时保留 NTSC 分数帧率）；接入 `vfx-packaging-service.ts`、`vfx-scene-runtime.ts`、`vfx-metal-stage.ts` 与 `input/metal-stage.mjs`；`scripts/build-macos-metal-stage-helper.mjs` 与 `package.json`（`build:mac` 在 `fetch:ffmpeg:mac` 后 stage LGPL `ffmpeg`/`ffprobe` 及 `@loader_path` dylib 并重签）；`VfxPackagingStage.tsx` 对旧版 `kind:"video"` 隐藏不生效的帧率选择器。 | `electron/ai-edition/vfx-metal-stage.test.ts`（验证 LGPL VideoToolbox 选择、`parseFfmpegProbeStderr` 解析 `29.97 -> 30000/1001`、真 CLI 探测 `capabilities`）；本机实测 `./electron/native/bin/darwin-arm64/ffmpeg` 与 `ffprobe` 脱离构建路径正常运行，具备 `h264_videotoolbox`/`aac`/`aac_at`/`amix`/`alimiter`/`apad`。 | 干净无开发工具的 macOS/Windows 安装包启动与端到端导出实测。 |
| P1-3 归档成片复用与保留元数据 | 已修复 | `electron/ai-edition/vfx-metal-stage.ts` 与生成的 `input/metal-stage.mjs`（记录 `outputSha256`，当 `work/metal-cache/` 被清空时核验 `outPath` 及 `.meta.json` 的 `cacheKey` + `outputSha256` 直接复用既有归档成片并回填缓存；未传 `designSource`/`playbackWindow` 时保留既有元数据不覆盖成 `null`）。 | `electron/ai-edition/vfx-metal-stage.test.ts`（`P1-3/P1-4:` 用真实生成的 `input/metal-stage.mjs` + 模拟 GPU/FFmpeg 计数：首次 4 段 4 次调用，清空 `work/` 仅替换第 3 段后**断言第 2 轮仅调用渲染 1 次**，1/2/4 段 `reusedFromArchive: true` 且 `archivedDesignFile` 与 `playbackWindow` 完整保留）。 | 无代码级遗留。 |
| P1-4 区域截图边界与元数据消费 | 已修复 | `electron/ai-edition/vfx-scene-runtime.ts`（`projectWorldBoundsToViewportCrop` 无有效交集返回 `null`；`captureCanvasRegionToPng` 对无效 `zoneId` 与画外区域明确抛错并原子写入保留旧文件，`.capture.json` 同走 `assertSafeWorkspacePath`；`snap.mjs capture-region` 支持 `--crop` / `--uv`）；`vfx-metal-stage.ts` 与 CLI 自动读取 `<texture>.capture.json` 推导 `aspect` 并归档 `captureMetadata`。 | `electron/ai-edition/vfx-media-sync.test.ts`（`(1500,0,200,100)` 投影返回 `null`，不存在 `zoneId` 抛错且保留旧 PNG）；`electron/ai-edition/vfx-metal-stage.test.ts`（真实 CLI 拒绝 symlink 输出且不改外部文件，自动消费 `800×400` 截图 sidecar 得出 `aspect=2.0`）。 | Electron 实机截图到 Metal 渲染端到端视觉验收。 |
| P1-5 祖先遮挡与关键错误阻断 | 已修复 | `electron/ai-edition/vfx-cursor-swarm.js`（forward pass 后沿完整祖先链计算 `effectiveVisibleAt`，检出 `severity:"error"` 的 `ancestor_occludes_peak` 与 `peak_delayed_by_dependency`；双 ID 均省略的非 `hold` 分镜检出 `storyboard_peak_unmapped`）；`electron/ai-edition/vfx-production.ts`（任何 `severity:"error"` 的画布诊断在 `patch`/`retime` 阶段同样阻断封存并触发修复循环）。 | `electron/ai-edition/vfx-cursor-swarm.test.ts`（`P1-5:` 复现 `A(4s) > B > C(2s)` 精准报 `ancestor_occludes_peak` 与 `storyboard_peak_unmapped`）；`electron/ai-edition/vfx-production.test.ts`（`P1-5:` 断言 `patch` 收到 `ancestor_occludes_peak` 时拒绝封存并进入第 2 轮修复）。 | 真实口播全片 `retime` 验收。 |
| P1-6 手机镜头与芯片触点外表面 | 已修复 | `carriers/carrier_iphone.metal`（机身 `outerD=0.064`，相机岛凸出至 `z=-0.102`，三枚镜片凸出至 `z=-0.130`）；`carriers/carrier_ai_chip.metal`（基板顶面 `z=+0.048`，外环触点凸出至 `z=+0.066`，能量灯带 `z=+0.068`，IHS 顶盖 `z=+0.108`）；`core/post.metal` + `host/render.mm` 新增 `--probe-ray` GPU 轴向首命中探针。 | `electron/ai-edition/vfx-metal-stage.test.ts`（跨平台 SDF 轴向首命中数值断言 + Apple M4 实机 GPU `--probe-ray` 实测：iPhone 3 镜片 `z=-0.1304/matId=3`、相机岛 `z=-0.1021/matId=1`、背面 `z=-0.0644/matId=0`、屏幕 `z=+0.0644/matId=2/faceMask=1`；AI 芯片 IHS `z=+0.1084/matId=1/faceMask=1`、灯带 `z=+0.0683/matId=4`、触点 `z=+0.0665/matId=1`、基板 `z=+0.0483/matId=0`）。 | 真实贴图下 5 载体视觉观感验收。 |

### 第三轮验证门禁结果（2026-12-28）
- **轻量检查命令**：`npx vitest run electron/ai-edition/vfx-*.test.ts src/lib/ai-edition/store/{cursorSwarmPreset,metal3dPreset,vfxStylePresets}.test.ts -t '^(?!.*probes real Apple GPU)'`
  - 结果：**13 个测试文件，120 通过 / 0 失败 / 1 跳过（Apple GPU 硬件测试）**（`2.62s`）。
- **Apple M4 实机 GPU 测试（单列）**：`npx vitest run electron/ai-edition/vfx-metal-stage.test.ts`
  - 结果：**6 通过 / 0 失败 / 0 跳过**（`3.19s`，含 GPU 轴向命中探针与归档成片复用）。
- **类型与静态检查**：`npx tsc --noEmit`（0 errors）、`npx tsc -p tsconfig.test.json --noEmit`（0 errors）、`git diff --check`（0 issues）、27 个改动/新增 TS/TSX/JS/MJS 文件 `npx biome check`（0 errors / 0 warnings）。
- **本轮新增文件**：`electron/ai-edition/vfx-ffmpeg-encoder.ts`。

---

## 第四轮返修清零记录（Gemini · 2026-12-28）

> 针对 Codex 第三轮验收报告（`VibeMotion-R3-repro.cjs` 16 PASS / 15 FAIL + 静态审查项）全部 8 类剩余缺陷完成逐项修复并沉淀进仓库单测。未操作桌面 UI、未做主观视觉/音频验收，相关项继续标明“待实测”。

| 编号 | 状态 | 修复文件与根因闭环 | 仓库回归测试与复现脚本结果 | 待实测事项 |
|---|---|---|---|---|
| P0-2 重复失败定位、帧显示区间与尾帧取消 | 已修复 | `electron/ai-edition/vfx-scene-runtime.ts`（未命中 `presentedFrameState` 已验证快速路径时不再因 `currentTime` 相等而跳过 `rVFC` 与 seek；新增 `isPresentedFrameValid` 按 `[pts, pts + 1/sourceFps)` 显示区间校验 25/29.97/30fps 母带帧；`exportVfxSceneToMp4` 在每步、`onProgress` 后及 `rename` 前严格 `assertNotAborted()` 并监听 `abort` 杀掉编码进程，缺 H.264/AAC 编码器时显式报错不静默回退）；`electron/ai-edition/vfx-ffmpeg-encoder.ts`（兼容标准 3 参数回调 mock 的 `execFile`）。 | `vfx-media-sync.test.ts` 新增 2 个专项测试 + `VibeMotion-R3-repro.cjs` 全部 P0-2 用例（重复定位 `-2/60`/`-0.25`/`null` 稳定返回 `ok:false`、`25`/`29.97`/`30fps` 区间全通过、最后一帧 99% 取消保留原 MP4 且不报 100%）。 | 真实 Electron Chromium 解码器 60fps 导出性能与长时间取消稳定性。 |
| P0-3 交接尾帧一致、PiP 样式与多桥接协同 | 已修复 | `electron/ai-edition/vfx-scene-runtime.ts`（`registerMediaVideo` 与 `computeMediaLocalTime` 支持 `visibleEndSec` 覆盖交接淡出尾段及 `returnSec` 保持段，稳定锁在末帧确保直跳与连续推进画面一致；取消 `initialSpeakerStyle` 空样式覆盖，改用按 `speakerEl` 索引的共享 `savedSpeakerStyles` WeakMap；新增 `transitionBridges` 聚合协同，空闲桥接不再覆盖活动桥接的画布与遮罩状态）。 | `vfx-media-sync.test.ts` 断言 `7.1s` 与 `10.1s` 直跳与先前进再跳可见帧完全一致；`vfx-cursor-swarm.test.ts` 断言返回小窗重复渲染两帧几何完全一致且双桥接共享 `#world`/`speaker` 不互相覆盖；`VibeMotion-R3-repro.cjs` P0-3 全绿。 | 真实合成帧像素级无缝交接视觉验收。 |
| P1-1 父冻结脚本丢失拒绝静默回退 | 已修复 | `electron/ai-edition/vfx-draft.ts`（`begin()` 已记录 `inheritedFrozenRuntime` 后，若 `stage()` 复制时源文件缺失，直接抛出明确错误，绝不静默回退依赖 `../../input/scene-runtime.js`；保留旧版无冻结脚本归档的兼容路径）。 | `vfx-draft-runtime-freeze.test.ts` 新增断言 + `VibeMotion-R3-repro.cjs` P1-1 全绿。 | 无代码级遗留。 |
| P1-2 CI 打包顺序、打包门禁与 Shader 编译校验 | 已修复 | `.github/workflows/build.yml`（在 `Vendor LGPL ffmpeg` 之后补跑 `npm run build:native:metal:mac`）；`scripts/before-pack.cjs`（`MAC_REQUIRED` 纳入 `metal-stage-render`、`ffmpeg`、`ffprobe`）；`electron/ai-edition/vfx-ffmpeg-encoder.ts` 与 `vfx-metal-stage.ts`（`multiClipBake` 纳入 `fullExport`）；`host/render.mm`（`--check --shader-dir` 实机读取并编译核心着色器，返回 `shadersCompiled`）。 | `vfx-metal-stage.test.ts` 静态校验 CI 顺序与 `before-pack.cjs` 必选清单；Apple M4 实机执行 `./electron/native/bin/darwin-arm64/metal-stage-render --check --shader-dir ...` 返回 `{"available":true,"device":"Apple M4","shadersCompiled":true}`。 | CI 完整 macOS 打包产物及干净系统安装包启动与导出实测。 |
| P1-3 损坏缓存与无哈希归档拒绝 | 已修复 | `electron/ai-edition/vfx-metal-stage.ts`（TS API 与生成 CLI 统一增加 `.sha256` 伴生校验 `verifyAndCleanCachedMp4` / `verifyAndCleanCachedFile`，发现 0 字节或哈希损坏缓存自动清理并回退至完好归档；归档复用严格要求 `outputSha256` 存在且 64 位 SHA-256 匹配）。 | `vfx-metal-stage.test.ts` + `VibeMotion-R3-repro.cjs`（`hash` / `nohash` / `badcache` 全部通过，0 字节损坏缓存不再覆盖完好成片，无哈希归档触发重渲染）。 | 无代码级遗留。 |
| P1-4 截图原子回滚、换图清旧裁剪与 `targetUv` 贯通 | 已修复 | `electron/ai-edition/vfx-scene-runtime.ts`（`captureCanvasRegionToPng` 即使同时传入 `zoneId` 与 `crop` 也先校验画外区域；替换 PNG 前先原子备份旧 PNG，元数据替换失败自动回滚恢复旧 PNG）；`vfx-metal-stage.ts`（换新贴图且无新 sidecar 时清空 `captureMetadata`，不再继承旧图裁剪与宽高比；新增 `normalizeTargetUv` 贯通 `--uv`、`cacheKey`、`meta.params.uvRect`）；`core/common.metal`、`core/optics.metal`、`host/render.mm`（`StageUniform.uvRect` + `--uv` 子矩形 UV 采样）。 | `vfx-media-sync.test.ts` 验证元数据替换失败回滚旧 PNG；`vfx-metal-stage.test.ts` 验证换图不继承旧裁剪、`cacheKey` 稳定且 `--uv` 改变 `cacheKey`；`VibeMotion-R3-repro.cjs` P1-4 全绿。 | 截图子区域到 Metal 载体贴图映射的真实画面视觉验收。 |
| P1-5 明确指定丢失目标升为 error | 已修复 | `electron/ai-edition/vfx-cursor-swarm.js`（非 `hold` 分镜中明确指定的 `storyboard_zone_missing`、`storyboard_target_missing`、`storyboard_target_wrong_zone` 升级为 `severity: "error"`，自动阻断封存并驱动修复）。 | `vfx-cursor-swarm.test.ts` 新增断言 + `VibeMotion-R3-repro.cjs` P1-5 全绿。 | 真实口播全片 `retime` 验收。 |

### 第四轮验证门禁结果（2026-12-28）
- **Codex 第三轮复现脚本**：`node --no-warnings --experimental-vm-modules "/Users/wangzijin/.codex/visualizations/2026/12/27/01a2b5b1-cf32-75c0-b488-af3b38f7936f/VibeMotion-R3-repro.cjs"`
  - 结果：**通过 31 / 未通过或异常 0**（退出码 0）。
- **轻量全量 VFX 单元测试**：`npx vitest run electron/ai-edition/vfx-*.test.ts src/lib/ai-edition/store/{cursorSwarmPreset,metal3dPreset,vfxStylePresets}.test.ts -t '^(?!.*probes real Apple GPU)'`
  - 结果：**13 个测试文件，124 通过 / 0 失败 / 1 跳过**（仅跳过实机 Apple GPU 测试）。
- **Apple M4 实机 GPU 测试**：`npx vitest run electron/ai-edition/vfx-metal-stage.test.ts`
  - 结果：**6 通过 / 0 失败 / 0 跳过**（含 `--check --shader-dir` 着色器实机编译、`--probe-ray` 轴向命中探针、损坏缓存/无哈希归档与 UV 参数验证）。
- **类型与静态检查**：`npx tsc --noEmit`（0 errors）、`npx tsc -p tsconfig.test.json --noEmit`（0 errors）、`git diff --check`（0 issues）、全部 28 个改动/新增 TS/TSX/JS/MJS/CJS 文件 `npx biome check`（0 errors / 0 warnings）。
- **待实测项**：Electron 桌面 UI 预览与导出、60fps 真实解码器长视频导出与取消、双引擎交接帧像素级视觉验收、5 载体实图主观视觉与离线音效试听、CI 签名 DMG/安装包在无开发工具机器上的安装运行。

---

## 第五轮（R4 补充复验项）清零记录（Gemini · 2026-12-28）

> 针对 Codex 第四轮复验报告（`VibeMotion-R3-repro.cjs` 31/31 已绿，`VibeMotion-R4-extra.cjs` 7 PASS / 9 FAIL + 静态复核建议）全部剩余路径完成精准修复，保留既有全部已通过改动。

| 编号 | 状态 | 修复文件与改动要点 | 回归验证结果 | 待实测事项 |
|---|---|---|---|---|
| R4-1 帧边界与全入口帧率传递 | 已修复 | `electron/ai-edition/vfx-scene-runtime.ts`（`isPresentedFrameValid` 对恒定帧率按 `expectedFrame = Math.floor(clamped * fps + 1e-6)` 与 `expectedPts = expectedFrame / fps` 严格判定，拒绝恰好落在新帧起点时慢 1 帧的旧帧；对未声明自身帧率的有限长附加视频在尾帧保持段识别合法末帧格点，并支持 `createTransitionBridge({ metalFps, demoFps })` 透传；`__zakiCheckMediaReady` 统一采用 `isPresentedFrameValid`；`captureVfxSceneSnapshots`、`captureCanvasRegionToPng`、`captureAnnotatedSceneFrames` 及 `VfxSnapshotServer` 均支持并透传 `sourceFps`）；`vfx-production.ts`、`vfx-packaging-service.ts`（审片、标注截帧、快照服务全部传入 `baseCut.fps`）。 | `VibeMotion-R4-extra.cjs` 全部母带帧判定、30/60fps 独立短片尾帧保持、审片与区域截图 25fps 采样全部通过；`vfx-media-sync.test.ts` 新增 `R4:` 回归用例。 | 真实 Electron Chromium 解码器 25/29.97/30/60fps 实机播放与导出。 |
| R4-2 跨区返回小窗首帧对齐 | 已修复 | `electron/ai-edition/vfx-cursor-swarm.js`（暴露 `stage.hasSpeaker(el)` 与 `window.__zakiIsSwarmSpeaker`，`setBridgeState(state, t)` 接收当前时刻 `t` 并立即按当前区域重算布局）；`electron/ai-edition/vfx-scene-runtime.ts`（`bridge.render(t)` 当目标讲者由 CursorSwarm 舞台接管时，返回小窗清除 `savedSpeakerStyles` 并交由 `__zakiSetSwarmBridgeState(sharedAll, t)` 即时写入当前区位置，不再把演示前旧坐标写回；无舞台独立视频保留原有样式恢复）。 | `VibeMotion-R4-extra.cjs` 跨区返回首帧与次帧均严格 `[34px, 34px]`；`vfx-cursor-swarm.test.ts` 新增前向跨区、倒退回切、直跳、重复渲染四场景断言。 | 实机双引擎切回小窗的帧级视觉对齐验收。 |
| R4-3 双重失败保底备份与同路径换图摘要校验 | 已修复 | `electron/ai-edition/vfx-scene-runtime.ts`（`captureCanvasRegionToPng` 写入 `pngSha256` 至 `.capture.json`；当元数据 rename 失败且备份恢复也失败时，绝不删除 `.bak.*.png`，并在异常中明确返回保留路径与双错误详情）；`electron/ai-edition/vfx-metal-stage.ts`（TS API 与生成 CLI 读取 `.capture.json` 时优先校验 `pngSha256 === textureSha256`，对无 `pngSha256` 的历史 sidecar 结合 `existingMeta.captureSidecarSha256` 识别同路径覆盖后未变的旧 sidecar 并自动忽略；`prepareMetalTexture` 覆盖 PNG 时同步清理过期 `.capture.json`）。 | `VibeMotion-R4-extra.cjs` 双失败保留旧图与同路径换图均通过；`vfx-media-sync.test.ts` 与 `vfx-metal-stage.test.ts` 新增回归断言。 | 无代码级遗留。 |
| R4-静态 按需能力前置门禁与全 5 载体着色器编译探针 | 已修复 | `electron/ai-edition/vfx-packaging-service.ts`（多片段烘焙前置检查 `videoCodec`、`multiClipBake` 及有音轨时的 `audioCodec`，不再静默回退 `"aac"`）；`electron/ai-edition/vfx-scene-runtime.ts`（导出前置探测编码器，有双轨混音需求时在生成 WAV 前校验 `audioMix`）；`native-engines/metal-stage/host/render.mm`（`--check --shader-dir` 循环编译全部 5 个载体着色器并输出 `verifiedCarriers: 5`）。 | Apple M4 实机执行 `--check --shader-dir` 输出 `{"available":true,"device":"Apple M4","shadersCompiled":true,"verifiedCarriers":5}`；`vfx-media-sync.test.ts` 断言缺失混音滤镜在 WAV 前明确拒绝。 | CI 完整打包后在 `.app` 产物内执行工具自检与干净环境安装包实测。 |

### 第五轮验证门禁结果（2026-12-28）
- **Codex R3 原复现脚本**：`通过 31 / 未通过或异常 0`（退出码 0）。
- **Codex R4 补充复现脚本**：`通过 16 / 未通过 0`（退出码 0）。
- **轻量全量 VFX 单元测试**：`13 个测试文件，126 通过 / 0 失败 / 1 跳过`（仅跳过实机 Apple GPU 测试）。
- **Apple M4 实机 GPU 测试**（`vfx-metal-stage.test.ts`）：`6 通过 / 0 失败 / 0 跳过`（含 5 载体着色器编译探针与轴向命中探针）。
- **类型与静态检查**：`npx tsc --noEmit`（0 errors）、`npx tsc -p tsconfig.test.json --noEmit`（0 errors）、28 个文件 `npx biome check`（0 errors / 0 warnings）、`git diff --check`（0 issues）。



