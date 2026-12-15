# ZakiStudio 待办清单（TODO）

## 1. Motion Graphics（HTML/CSS/SVG 动效）导出支持
- **现状**：AI 生成的自由 HTML/CSS/SVG 动效（`type: "motion-graphic"`）在编辑器预览中正常实时渲染，但导出 MP4 时由于底层原生 Rust 合成器暂不支持直接渲染 HTML/CSS/SVG，在 [sceneDescription.ts](src/native/sceneDescription.ts) 中被暂时过滤，导致导出视频不包含这些动效。
- **目标**：实现动效的导出烘焙管线，使导出视频与预览画面 100% 一致。
- **候选方案**：
  - 导出前使用 Electron 离屏 `BrowserWindow`（或隐藏渲染器）按导出帧率逐帧驱动 Web Animations API / `--t` 截透明 PNG 序列（或透明通道视频），再交给原生合成器或 FFmpeg `overlay` 叠回成片。
  - 静态无动画动效可直接离屏栅格化为单张透明 PNG，走现有 `image` annotation 通道，零额外性能开销。

## 2. 双语字幕导出样式精细对齐（可选）
- **现状**：预览中双语字幕下方译文为原文 78% 字号、非粗体、略透明；导出受限于 Rust 合成器单文本样式，目前以 `\n` 同字号两行输出。
- **目标**：后续若扩展原生合成器文本样式或拆成主/副两个合成文本层，让导出双语字幕的字号与层级与预览完全一致。
