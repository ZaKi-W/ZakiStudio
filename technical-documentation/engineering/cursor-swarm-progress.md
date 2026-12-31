# CursorSwarm 续开发记录

2026-12-27 · 首版已写入工作区，未提交。范围为规格书第三章及其风格接入。按效果独立实现，未复制参考项目代码和素材。原始规格在本机 AI-TEST/ZakiStudio-VibeMotion-TechSpec.md。

## 已接入

- `electron/ai-edition/vfx-cursor-swarm.js` 由 `vfx-scene-runtime.ts` 以 Vite raw 形式嵌入 scene-runtime.js，不需要额外网络资源。使用母带逻辑尺寸，字体、图片就绪后测量。显式标记优先，自动识别基础 DOM，按依赖和绝对时间预排。支持画框、媒体扫入、逐字、直线、参考线、复制间距、姓名标签、尾声游走、镜头关键帧及可选讲者避让。
- `src/lib/ai-edition/store/vfxStylePresets.ts` 新增「Figma 多光标 · 无限画布施工」。旧库增量下发，保留原有自定义预设。选择该风格生成新场景，旧版场景不会被自动改写。
- `vfx-direction.ts` 对含舞台调用的风格简报增加策划、制作、返工与审片提示。AI 根据已有分镜的 peakSec 标记关键内容，未新增结构化分镜字段。
- 预览和 MP4 导出共用施工事件及合成函数。导出先收集事件，经 `vfx-sfx-offline.ts` 校验并分块写入临时立体声 WAV，再按母带有无音轨选择 FFmpeg 映射或混音，结束清理。只覆盖本风格，旧版 trigger 音效不在其中。

## 最小使用方式

在 scene.html 放置铺满视口的 #viewport，内部放置同级的 #world 和唯一的 video#base-video。#world 内的 #a、#b 为互不嵌套的绝对定位容器。载入原有 scene-runtime.js 后同步完成注册。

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

- 关键字用纯文本叶节点，data-peak 是绝对秒数。data-swarm 支持 rect、text、line、media、master、duplicate、skip。母版与复制项连续同级。演示区传 speaker 为 demo。无真人可省略舞台 speaker 并由场景控制母带。
- 依赖关系优先，避免后续任务的峰值早于父节点。以母带像素布局，避免在画布内部使用 vw/vh 和 CSS 动画。stage.ready 完成后可读取 stage.getAudioEvents()。

## 验证与下一步

以下 6 个文件共 47 个针对性测试通过。应用、测试两套 TypeScript 检查和改动文件 Biome 检查通过。

```sh
npx vitest run electron/ai-edition/{vfx-cursor-swarm,vfx-sfx-offline,vfx-production,vfx-packaging-service}.test.ts src/lib/ai-edition/store/{cursorSwarmPreset,vfxStylePresets}.test.ts
npx tsc --noEmit
npx tsc -p tsconfig.test.json --noEmit
```

1. 先看 git status，注意新增 JS、合成器和测试仍为未跟踪文件。未启动桌面、未做视觉对比、未真实导出或试听。jsdom 测试模拟了 DOM 几何、Canvas 调用，音频测试覆盖事件、PCM 与 FFmpeg 参数。没有验证真实编码器异常退出、真实字形布局及 GPU 合成。
2. 若用户要求实机验收，优先验证一条横屏和一条竖屏中文口播，检查跨区随机 seek、相同时间预览与导出、演示区切换及有声和无声母带。确认正式包 FFmpeg 的 amix、alimiter、libx264 能力。默认仍遵守用户不做桌面测试和视觉对比的要求。
3. 尚待打磨复杂嵌套复制、曲线钢笔、标签碰撞、首区参考线入场、长句节奏、混音听感与历史运行时版本固定。小窗根据各区域入口构图选择角落，未做人脸追踪。自动布局和镜头叙事仍依赖 AI 编排。
4. 尚未开始 Metal。待 CursorSwarm 验收后按用户安排另行推进。
