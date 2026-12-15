# Windows 侧人像抠图（Portrait Matting）待办清单

目前人像抠图 V1（透明去背 / 背景虚化 / 虚拟背景 / 自定义描边，涵盖画中画与纯口播 `camera-only` 预览及导出）已在 **macOS（Apple Vision + Metal）** 完成全链路闭环。本文件记录后续在 Windows 机器上需要补齐与验证的事项。

---

## 一、Windows D3D11 导出合成器编译与实机校验

`crates/compositor/src/shaders.hlsl` 与 `crates/compositor/src/compositor_windows.rs` 已按 D3D11 规范同步实现 `ps_portrait_blur_h`、`ps_portrait_composite` 以及 `draw_portrait_layer`（支持 PiP 摄像头与 `camera-only` 主轨），但在 macOS 上无法做 Windows 目标编译校验：

- [ ] 在 Windows 环境运行 `cargo check --manifest-path crates/Cargo.toml -p openscreen-compositor -p compositor-view-napi` 与 `cargo test`，确认 HLSL 着色器（`ps_5_0`）编译及 D3D11 绑定无错误。
- [ ] 使用 `npm run build:win` 重新构建 Windows 原生 `compositor_view.node`。
- [ ] 实机验证 4 种模式导出（MP4 + GIF）：
  - [ ] `cutout`（透明去背，无矩形投影/圆角裁剪）
  - [ ] `blur`（背景虚化，滑块强度与预览一致）
  - [ ] `virtual`（纯色 / 渐变 / 内置壁纸 / 自定义上传图片）
  - [ ] 人像描边（开关、自定义颜色、粗细）
  - [ ] 画中画模式 + 纯口播（`camera-only`）模式分别验证。

---

## 二、Windows ONNX RVM（Robust Video Matting）抠图引擎接入

目前 `electron/matte/engines.ts` 中 `defaultEngineFor("win32")` 返回 `null`（UI 正常提示不可用），后续按现有契约补齐即可：

- [ ] **模型下载与校验**：复用 `electron/stt/modelManager.ts` 范式（pinned revision + SHA-256 + `.partial` 原子重命名 + `hf-mirror` fallback），下载 RVM ONNX 模型（如 `rvm_mobilenetv3_fp32.onnx`）到 `userData` 缓存目录，不入库 git。
- [ ] **Windows Matte Helper**：
  - 推理后端优先 `ONNX Runtime + DirectML`（GPU 加速），失败时回退 CPU；
  - 维护 RVM 时序隐藏状态 `r1i..r4i` 以避免帧间闪烁；
  - 复用 `crates/compositor/src/matte/protocol.rs` 的 JSON Lines 协议（`ready` / `progress` / `done` / `cancelled` / `error`）以及 `MatteEncoder` 输出契约（BT.709 limited-range Y 通道承载 Alpha、无 B 帧、短 GOP、单调 PTS/DTS）。
- [ ] **注册引擎**：
  - 新增 `electron/matte/onnxRvm.ts`（`id: "onnx-rvm"`，与 `src/lib/ai-edition/portrait/config.ts` 中 `MatteEngineId` 保持一致）；
  - 在 `electron/matte/engines.ts` 的 `defaultEngineFor` 中接入 `if (platform === "win32") return onnxRvmEngine;`；
  - 在打包脚本与 `electron-builder.json5` 中随包分发 Windows helper 与所需运行时 DLL。
- [ ] **单测与实机冒烟**：补充 `onnxRvm.test.ts` 与 Windows 实机录屏 → 生成遮罩 → 预览 → 导出端到端测试。
