# Evaluating AI video effects

Use these cases to check whether a change to the director prompt works beyond a single subject or style. They are synthetic test briefs. No recordings, model runs, or visual scores are included.

## Production path

One request uses the selected CLI for planning, production and independent review. A fresh request or remake starts with an empty output folder. A redesign or refinement copies the selected archive. A small correction or retime skips the separate planning and critic calls, keeping technical render checks. A legacy scene can be patched without a storyboard. The complete current brief travels separately from the text that determines scope. Personal preferences from other sessions are only included in the distillation request when the user opts in, and become defaults on save.

The host checks the plan before production. It allows one additional planning pass for errors or risks and at most two scene repairs across technical and creative checks. The selected model reviews the actual composited samples. Codex receives the JPEGs with the review request, while Antigravity opens them through its workspace tools. Up to 20 samples include annotations. Review metadata records the observed times. Partial coverage, inconclusive review, render failure, cancellation and CLI errors all prevent publication. An unavailable reviewer cannot be treated as a pass. A model can still misjudge frames, particularly for short movements and fine detail.

Under the project's VFX workspace, inspect `versions/<id>/.zaki/` for the storyboard, inspection report, review and sampled frames. Paths in the archived inspection report are relative to that directory. Quick edits omit the independent review. The active working copy is in `output/`. Legacy or manually changed output can be preserved in `work/previous-*/`. Historical MP4 versions remain playable and exportable. New runs require a seekable real-time HTML scene.

The app prepares `input/assets.mjs` in each project. Run `node input/assets.mjs help` there to see the supported local formats, original SVG registration, offline Lucide icons, self-contained GLB import and public URL options. Assets include source records under `output/assets/` and can be restored from `work/asset-cache/`. Source and licensing claims are supplied by the importer. The host does not verify rights or supply a cloud image-generation account.

## Automated checks

Run `npx vitest run electron/ai-edition/vfx-storyboard.test.ts`. The [tests](../../electron/ai-edition/vfx-storyboard.test.ts) use small in-memory plans and need no model, video, or desktop session. The [storyboard module](../../electron/ai-edition/vfx-storyboard.ts) defines the JSON shape and the instructions together.

| Result | Interpretation |
| --- | --- |
| `errors` | Missing fields, blank descriptions, absent asset sources, invalid time ranges, gaps, overlaps or a mismatched duration make the plan unusable. Repair the plan before sampling. |
| `warnings` | Review cues. A repeated visual device can be intentional. Preserve it when the footage or brief explains its purpose. |
| `stats` | Counts and durations derived from the model’s declarations. They do not measure the pixels. |
| `samples` | Up to 16 unique timestamps per pass, in seconds. The selection includes the ends, a key action and its neighbors, both sides of a cut when possible, and examples of suspect reuse. Remaining slots go to underrepresented intervals. |

The analyzer flags typography covering at least half the running time. It flags a layout or motion used in three consecutive beats or in at least three beats covering half the **beat count**. It also checks for the same layout across different declared relationships, even when that layout appears only twice. Matching ignores case, width variants, spaces, underscores and hyphens. It cannot recognize different descriptions of the same animation. The review set is deliberately bounded and may miss short defects.

## Cross-genre cases

For a generation evaluation, supply a clip with the listed evidence and the brief in the second column. Keep the expected outcome and failure example out of the generation prompt. Use the same clip, model, effort, preset and rules when comparing changes. Start each fresh generation in a clean project context.

| Clip and available evidence | Brief | What to verify | Failure example |
| --- | --- | --- | --- |
| 24 s explainer. Three preparation steps, three simultaneous workstations, then a handoff between two of them | 帮观众看懂整个制作过程。 | The viewer can distinguish sequence, parallel roles and a transfer. The handoff connects the same objects already introduced. | Three copies of a numbered progress line, implying one role starts after the previous one finishes. |
| 12 s software capture. A setting is toggled at 4 s and its preview updates at 5 s | 展示这个设置会改变哪里。 | The control is identifiable before the click. The affected region stays visible as the result appears. | A floating UI replica covers the real response or shows a result before the click. |
| 18 s data explainer. The source gives only 8 units before a change and 12 after it | 讲清楚变化有多大。 | Both values have the same unit and scale. An increase of 4 is distinguishable from an increase of 50%. | Independent number pop-ups, inconsistent axes, or invented intermediate observations. |
| 16 s cooking demonstration. The same mixture visibly changes consistency twice | 让人知道什么时候可以停手。 | The viewer can see the texture and utensil at the decision point and follow what changed. | Decoration or a recipe card hides the only visible cue. |
| 35 s unbroken shot of a loom with no dialogue or transcript | 保留织机运转的节奏。 | The shuttle remains traceable. A single uninterrupted shot can succeed. | Arbitrary regular title cuts or an invented explanation of the mechanism. |
| 9 s title sequence. The supplied three words are the entire subject | 只用这三个字做动态排印，重复同一版式。 | The words stay readable and the repeated movement supports the requested rhythm. Accept a justified typography warning. | Unrequested icons or extra cuts inserted to suppress a warning. |
| 15 s product commentary with no product screenshot or retrievable asset | 解释两个功能之间的联系。 | A supported visual analogy or the source footage conveys the connection. The plan identifies the actual source. | A fictional screenshot presented as the real product. |

## Review evidence

For each case record the active rules, the plan, the timestamps examined, and the visible subject before and after the important action. Check the following independently.

1. **Meaning.** Can a viewer identify the relationship or decision from the intended visual evidence? When typography is the subject, check the order and readability of the words.
2. **Timing.** Does the result follow its trigger and stay visible long enough to inspect? Check the frames on both sides of a cut for lost context.
3. **Fidelity.** Trace claims and assets to the supplied material. Check for obscured evidence, unsupported details and misleading scales.
4. **Range.** Look across the full sequence for repeated staging that erases a change in meaning. A recurring visual identity can help the viewer follow a subject.

Mark each item as supported, contradicted or unverified and include a timestamp for any failure. A successful parse, a low warning count and a model’s own completion summary do not establish visual quality. A still sequence can show positions and ordering. Judging playback smoothness or exact synchronization requires a playback review.
