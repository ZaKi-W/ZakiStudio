// Embedded verbatim in scene-runtime.js. Keep this browser-only and self-contained.
window.ZakiVFX.cursorSwarm = (() => {
	const { width, height } = window.ZakiVFX;
	const clamp = (x) => Math.max(0, Math.min(1, x));
	const smooth = (x) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2);
	const mix = (a, b, p) => a + (b - a) * p;
	const MAX_TEXT_DUR = 2.8;
	const MAX_DRAG_DUR = 2.2;
	const MIN_READ_HOLD = 0.35;
	const RULER_SIZE = 20;

	function element(target) {
		const el = typeof target === "string" ? document.querySelector(target) : target;
		if (!(el instanceof HTMLElement)) throw new Error("CursorSwarm: missing element " + target);
		return el;
	}
	function randomFor(seed) {
		let state = 2166136261;
		for (const ch of String(seed)) state = Math.imul(state ^ ch.charCodeAt(0), 16777619);
		return () => {
			state = (state + 0x6d2b79f5) | 0;
			let v = Math.imul(state ^ (state >>> 15), 1 | state);
			v ^= v + Math.imul(v ^ (v >>> 7), 61 | v);
			return ((v ^ (v >>> 14)) >>> 0) / 4294967296;
		};
	}
	function cameraAt(keys, t) {
		let prev = keys[0];
		for (const next of keys.slice(1)) {
			if (t < next.at) {
				const span = Math.min(next.transition, next.at - prev.at);
				if (span <= 0) return prev;
				const p = smooth(clamp(1 + (t - next.at) / span));
				return {
					x: mix(prev.x, next.x, p),
					y: mix(prev.y, next.y, p),
					zoom: mix(prev.zoom, next.zoom, p),
				};
			}
			prev = next;
		}
		return prev;
	}
	function cubicPoint(p0, p1, p2, p3, t) {
		const u = 1 - t;
		return {
			x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
			y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
		};
	}
	function segmentGraphemes(text) {
		if (!text) return [];
		if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
			return Array.from(
				new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text),
				(s) => s.segment,
			);
		}
		return Array.from(text);
	}
	function collectTextCarets(el, origin) {
		const textNodes = [];
		const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		let node = walker.nextNode();
		while (node) {
			if (node.nodeValue && node.nodeValue.length > 0) textNodes.push(node);
			node = walker.nextNode();
		}
		if (!textNodes.length) return { carets: null, chars: segmentGraphemes(el.textContent || "") };
		const carets = [];
		const chars = [];
		const range = document.createRange();
		for (const tn of textNodes) {
			const segments = segmentGraphemes(tn.nodeValue || "");
			let offset = 0;
			for (const ch of segments) {
				chars.push(ch);
				offset += ch.length;
				try {
					range.setStart(tn, offset - ch.length);
					range.setEnd(tn, offset);
					const rects = range.getClientRects?.();
					const r =
						(rects && rects.length ? rects[rects.length - 1] : null) ??
						range.getBoundingClientRect?.();
					carets.push(
						r && (r.width > 0 || r.height > 0)
							? { x: r.right - origin.left, y: r.top - origin.top, h: r.height || 16 }
							: null,
					);
				} catch {
					carets.push(null);
				}
			}
		}
		return { carets, chars };
	}
	function parseBezierSpec(el, b) {
		const raw = el.dataset?.bezier;
		if (raw) {
			const nums = raw.split(/[\s,]+/).map(Number);
			if (nums.length === 4 && nums.every(Number.isFinite)) {
				return {
					p0: { x: b.x, y: b.y },
					p1: { x: b.x + nums[0], y: b.y + nums[1] },
					p2: { x: b.x + nums[2], y: b.y + nums[3] },
					p3: { x: b.x + b.w, y: b.y + b.h },
				};
			}
		}
		const curve = el.dataset?.curve;
		if (
			curve === "cubic" ||
			curve === "quadratic" ||
			(b.w > 12 && b.h > 12 && b.w < b.h * 3 && b.h < b.w * 3)
		) {
			const bend = curve === "quadratic" ? 0.5 : 0.35;
			return {
				p0: { x: b.x, y: b.y },
				p1: { x: b.x + b.w * bend, y: b.y },
				p2: { x: b.x + b.w * (1 - bend), y: b.y + b.h },
				p3: { x: b.x + b.w, y: b.y + b.h },
			};
		}
		return null;
	}
	function hasOnlyInlineChildren(el) {
		if (!el.children.length) return true;
		for (const child of el.children) {
			if (child instanceof HTMLElement && child.dataset.swarm) return false;
			const tag = child.tagName.toLowerCase();
			if (
				!["span", "strong", "em", "b", "i", "code", "mark", "br", "small", "sub", "sup"].includes(
					tag,
				)
			) {
				return false;
			}
		}
		return Boolean(el.textContent?.trim());
	}
	function scan(zone, origin, diagnostics, totalDuration) {
		const { root, start, duration } = zone;
		const tasks = [];
		const edges = new Map();
		const nodes = new Map();
		const mastersById = new Map();
		const zoneSeed = zone.seed ?? zone.id;
		const agents = Math.max(1, Math.min(12, Math.floor(zone.agents || 8)));
		const offset = Math.floor(randomFor(zoneSeed + ":offset")() * agents);
		const local = (el) => {
			const r = el.getBoundingClientRect();
			return { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
		};
		const box = local(root);
		if (!box.w || !box.h) {
			diagnostics.push({
				code: "invalid_zone_bounds",
				severity: "error",
				zoneId: zone.id,
				message: `Zone "${zone.id}" has zero width or height (${box.w}x${box.h}).`,
			});
		}

		// Optional beat-to-element peak overrides from zone.beats
		const beatPeaks = new Map();
		if (Array.isArray(zone.beats)) {
			for (const beat of zone.beats) {
				if (beat?.targetId && Number.isFinite(beat.peakSec)) {
					beatPeaks.set(beat.targetId, beat.peakSec);
				}
			}
		}

		for (const el of [root, ...root.querySelectorAll("*")]) {
			if (
				!(el instanceof HTMLElement || el instanceof SVGSVGElement) ||
				el.closest('[data-swarm="skip"]')
			) {
				continue;
			}
			const b = local(el);
			if (!b.w || !b.h) continue;
			const css = getComputedStyle(el);
			const explicitKind = el.dataset.swarm;
			let kind = explicitKind;
			if (!kind) {
				if (el.matches("img,video,svg,canvas")) kind = "media";
				else if (el.matches("hr") || Math.min(b.w, b.h) <= 2) kind = "line";
				else if (hasOnlyInlineChildren(el) && el.textContent?.trim()) kind = "text";
				else if (
					(css.backgroundColor &&
						!["transparent", "rgba(0, 0, 0, 0)"].includes(css.backgroundColor)) ||
					Number.parseFloat(css.borderWidth) > 0 ||
					Number.parseFloat(css.borderRadius) > 0
				) {
					kind = "rect";
				} else {
					continue;
				}
			}
			let parent = el.parentElement;
			while (parent && !nodes.has(parent)) parent = parent.parentElement;
			const container = nodes.get(parent);
			if (
				container?.kind === "duplicate" ||
				container?.kind === "text" ||
				container?.kind === "media"
			) {
				continue;
			}

			// Resolve master/duplicate with explicit markings taking strict precedence.
			const previous = nodes.get(el.previousElementSibling);
			const explicitMasterRef = el.dataset.master;
			const similar =
				previous &&
				previous.el.tagName === el.tagName &&
				Math.abs(previous.w - b.w) <= 4 &&
				Math.abs(previous.h - b.h) <= 4 &&
				previous.el.childElementCount === el.childElementCount;
			const isExplicitDuplicate = explicitKind === "duplicate";
			const isAutoDuplicate =
				!explicitKind &&
				similar &&
				["rect", "master", "duplicate"].includes(previous.kind) &&
				kind === "rect";

			let master = null;
			let refSibling = null;
			if (isExplicitDuplicate || isAutoDuplicate) {
				if (explicitMasterRef && mastersById.has(explicitMasterRef)) {
					master = mastersById.get(explicitMasterRef);
				} else if (previous) {
					master = previous.master ?? previous;
				}
				if (previous && (previous === master || previous.master === master)) {
					refSibling = previous;
				}
				kind = master ? "duplicate" : "rect";
			}

			const edge = [...edges.keys()].find((x) => Math.abs(x - b.x) <= 2) ?? b.x;
			edges.set(edge, (edges.get(edge) ?? 0) + 1);

			// Stable per-element RNG derived from zoneSeed + stable key (id or structural path)
			const siblingIndex = el.parentElement
				? Array.prototype.indexOf.call(el.parentElement.children, el)
				: 0;
			const stableKey = el.id || `${kind}:${siblingIndex}:${Math.round(b.x)}:${Math.round(b.y)}`;
			const taskRng = randomFor(`${zoneSeed}:${stableKey}`);

			const task = {
				...b,
				el,
				id: el.id || stableKey,
				kind,
				master,
				refSibling: refSibling ?? master,
				container,
				descendants: [],
				edge,
				agent: (tasks.length + offset) % agents,
				arc: (taskRng() - 0.5) * 100,
				opacity: el.style.opacity,
				alpha: Number(css.opacity || 1),
				clip: el.style.clipPath,
				scale: el.style.scale,
				translate: el.style.translate,
				font: Number.parseFloat(css.fontSize) || 16,
				bezier: kind === "line" ? parseBezierSpec(el, b) : null,
				skippedAnimation: false,
			};

			if (kind === "text") {
				const { carets, chars } = collectTextCarets(el, origin);
				task.carets = carets;
				task.chars = chars;
			}
			if (kind === "master" || el.dataset.masterId) {
				const key = el.dataset.masterId || el.id;
				if (key) mastersById.set(key, task);
			}
			for (let ancestor = container; ancestor; ancestor = ancestor.container) {
				ancestor.descendants.push(task);
			}
			tasks.push(task);
			nodes.set(el, task);
		}

		// Build true structural dependencies first (container, master + master descendants,
		// duplicate chain). Never fabricate fake blocking dependencies between unrelated
		// elements solely because round-robin modulo assigned them to the same cursor lane.
		const zoneEnd = start + duration;
		const reserveHold = Math.min(MIN_READ_HOLD, duration * 0.07);
		const defaultLimit = Math.max(start + 0.05, zoneEnd - reserveHold);

		for (const [orderIndex, task] of tasks.entries()) {
			task.orderIndex = orderIndex;
			const rawPeak =
				task.el.id && beatPeaks.has(task.el.id)
					? beatPeaks.get(task.el.id)
					: task.el.dataset.peak !== undefined && task.el.dataset.peak !== ""
						? Number(task.el.dataset.peak)
						: Number.NaN;
			if (Number.isFinite(rawPeak)) {
				if (rawPeak <= start || rawPeak > zoneEnd + 1e-6) {
					diagnostics.push({
						code: "peak_out_of_range",
						severity: "warning",
						zoneId: zone.id,
						elementId: task.id,
						message: `Element "${task.id}" data-peak (${rawPeak}s) is outside zone "${zone.id}" [${start}s, ${zoneEnd}s].`,
					});
				}
				if (totalDuration > 0 && rawPeak > totalDuration + 1e-6) {
					diagnostics.push({
						code: "peak_exceeds_duration",
						severity: "error",
						zoneId: zone.id,
						elementId: task.id,
						message: `Element "${task.id}" data-peak (${rawPeak}s) exceeds master duration (${totalDuration}s).`,
					});
				}
			}
			const peak = Number.isFinite(rawPeak)
				? clamp((rawPeak - start) / duration) * duration + start
				: Number.NaN;
			task.locked = Number.isFinite(rawPeak) && rawPeak > start && rawPeak <= zoneEnd + 1e-6;
			task.peakSec = task.locked ? peak : null;
			task.limit = task.locked ? peak : defaultLimit;
			task.deadline = task.limit;

			const masterDeps = task.master ? [task.master, ...task.master.descendants] : [];
			const siblingDep =
				task.refSibling && task.refSibling !== task.master ? [task.refSibling] : [];
			task.structuralDeps = [
				...new Set([task.container, ...masterDeps, ...siblingDep].filter(Boolean)),
			];

			// Detect impossible structural dependency where a locked prerequisite finishes after a locked dependent
			for (const dep of task.structuralDeps) {
				if (task.locked && dep.locked && dep.limit > task.limit) {
					diagnostics.push({
						code: "impossible_dependency",
						severity: "warning",
						zoneId: zone.id,
						elementId: task.id,
						message: `Element "${task.id}" peak (${task.limit.toFixed(2)}s) precedes dependency "${dep.id}" peak (${dep.limit.toFixed(2)}s).`,
					});
				}
			}
			for (let parent = task.container; parent; parent = parent.container) parent.lastChild = task;
		}

		// Propagate structural deadlines backward so non-locked containers/masters get scheduled
		// before their earlier-peaking dependents during EDF cursor lane assignment.
		for (let i = tasks.length - 1; i >= 0; i--) {
			const task = tasks[i];
			for (const dep of task.structuralDeps) {
				if (!dep.locked) {
					dep.deadline = Math.min(dep.deadline, Math.max(start, task.deadline - 0.08));
				}
			}
		}

		// Earliest-Deadline-First topological ordering over structuralDeps.
		const dependentsMap = new Map(tasks.map((t) => [t, []]));
		const inDegree = new Map(tasks.map((t) => [t, t.structuralDeps.length]));
		for (const task of tasks) {
			for (const dep of task.structuralDeps) {
				dependentsMap.get(dep)?.push(task);
			}
		}
		const readyQueue = tasks.filter((t) => (inDegree.get(t) ?? 0) === 0);
		const scheduledOrder = [];
		while (readyQueue.length > 0) {
			readyQueue.sort((a, b) => a.deadline - b.deadline || a.orderIndex - b.orderIndex);
			const next = readyQueue.shift();
			scheduledOrder.push(next);
			for (const child of dependentsMap.get(next) ?? []) {
				const rem = (inDegree.get(child) ?? 1) - 1;
				inDegree.set(child, rem);
				if (rem === 0) readyQueue.push(child);
			}
		}
		if (scheduledOrder.length < tasks.length) {
			const seen = new Set(scheduledOrder);
			for (const t of tasks) if (!seen.has(t)) scheduledOrder.push(t);
		}

		// Assign cursor lanes in EDF topological order so earlier-peaking independent elements
		// never wait behind later-peaking unrelated elements.
		const lanes = Array(agents).fill(null);
		let waves = 1;
		for (const [idx, task] of scheduledOrder.entries()) {
			const preferred = (idx + offset) % agents;
			let chosen = -1;
			let bestScore = Infinity;
			for (let step = 0; step < agents; step++) {
				const a = (preferred + step) % agents;
				const prev = lanes[a];
				if (!prev) {
					chosen = a;
					break;
				}
				const conflictsPeak = task.locked && prev.deadline > task.limit + 1e-4;
				if (!conflictsPeak) {
					const score = prev.deadline + step * 1e-5;
					if (score < bestScore) {
						bestScore = score;
						chosen = a;
					}
				}
			}
			const laneDep = chosen >= 0 ? lanes[chosen] : null;
			if (chosen < 0) {
				chosen = preferred;
			}
			task.agent = chosen;
			task.laneDep =
				laneDep && (!task.locked || laneDep.deadline <= task.limit + 1e-4) ? laneDep : null;
			task.dependencies = [
				...new Set([...task.structuralDeps, ...(task.laneDep ? [task.laneDep] : [])]),
			];
			task.wave = 1 + Math.max(0, ...task.dependencies.map((dep) => dep.wave || 0));
			waves = Math.max(waves, task.wave);
			if (!lanes[chosen] || task.deadline >= lanes[chosen].deadline) {
				lanes[chosen] = task;
			}
		}

		const baseSlot =
			Math.max(0.12, duration * 0.84) / Math.max(waves, Math.ceil(tasks.length / agents) + 1);

		function maxDurationFor(task) {
			if (task.kind === "text") return MAX_TEXT_DUR;
			if (task.kind === "duplicate" || task.kind === "rect" || task.kind === "media") {
				return MAX_DRAG_DUR;
			}
			return 1.2;
		}

		// Backward pass: tighten non-locked prerequisites so locked peaks stay readable on time.
		for (let i = scheduledOrder.length - 1; i >= 0; i--) {
			const task = scheduledOrder[i];
			const slot = Math.min(baseSlot, maxDurationFor(task));
			const reserved = Math.min(slot, Math.max(0.04, (task.limit - start) / task.wave));
			for (const dep of task.dependencies) {
				if (!dep.locked) {
					dep.limit = Math.min(dep.limit, Math.max(start, task.limit - reserved));
				}
			}
		}

		// Forward pass: schedule start/end; compress secondary tasks if a locked peak is squeezed.
		for (const task of scheduledOrder) {
			const slot = Math.min(baseSlot, maxDurationFor(task));
			let earliest = Math.max(start, ...task.dependencies.map((dep) => dep.end));
			if (task.locked && earliest > task.limit) {
				// Priority protection: guarantee locked element is readable at its peakSec.
				for (const dep of task.dependencies) {
					if (!dep.locked && dep.end > task.limit) {
						dep.end = Math.max(start, task.limit - 0.04);
						dep.start = Math.min(dep.start, dep.end);
						dep.skippedAnimation = dep.end - dep.start < 0.02;
					}
				}
				earliest = Math.max(start, ...task.dependencies.map((dep) => dep.end));
				// Never let a non-structural cursor-lane sharing edge delay a locked peak past peakSec.
				if (earliest > task.limit && task.laneDep && !task.structuralDeps.includes(task.laneDep)) {
					task.dependencies = [...task.structuralDeps];
					earliest = Math.max(start, ...task.dependencies.map((dep) => dep.end));
				}
			}
			const available = Math.max(0, task.limit - earliest);
			const lead = task.dependencies.length ? Math.min(slot * 0.08, available * 0.1) : 0;
			if (task.locked) {
				task.end = Math.max(earliest, task.limit);
				const desiredSpan = Math.min(slot, Math.max(0.06, task.end - (earliest + lead)));
				task.start = Math.max(earliest, task.end - desiredSpan);
			} else {
				task.end = Math.max(earliest, Math.min(task.limit, earliest + lead + slot));
				task.start = Math.min(task.end, Math.max(earliest + lead, task.end - slot));
			}
		}

		// Full ancestor-chain visibility verification (P1-5): a child task whose ancestor
		// finishes later than its peakSec is occluded by parent opacity=0 at peakSec.
		for (const task of tasks) {
			let maxAncestorEnd = task.end;
			let blockingAncestor = null;
			for (let anc = task.container; anc; anc = anc.container) {
				if (anc.end > maxAncestorEnd + 1e-4) {
					maxAncestorEnd = anc.end;
					blockingAncestor = anc;
				}
			}
			task.effectiveVisibleAt = maxAncestorEnd;
			if (task.locked && task.peakSec !== null) {
				if (blockingAncestor && blockingAncestor.end > task.peakSec + 1e-4) {
					diagnostics.push({
						code: "ancestor_occludes_peak",
						severity: "error",
						zoneId: zone.id,
						elementId: task.id,
						blockingElementId: blockingAncestor.id,
						message: `Element "${task.id}" peak (${task.peakSec.toFixed(2)}s) is occluded by ancestor "${blockingAncestor.id}" finishing at ${blockingAncestor.end.toFixed(2)}s.`,
					});
				} else if (task.end > task.peakSec + 1e-4) {
					const blockingDep = task.structuralDeps.find((dep) => dep.end > task.peakSec + 1e-4);
					diagnostics.push({
						code: "peak_delayed_by_dependency",
						severity: "error",
						zoneId: zone.id,
						elementId: task.id,
						blockingElementId: blockingDep?.id,
						message: `Element "${task.id}" cannot finish by peak (${task.peakSec.toFixed(2)}s); scheduled end is ${task.end.toFixed(2)}s${blockingDep ? ` (blocked by "${blockingDep.id}" ending at ${blockingDep.end.toFixed(2)}s)` : ""}.`,
					});
				}
			}
		}

		const guides =
			zone.rulers === false
				? []
				: [...edges]
						.filter(([, n]) => n >= 2)
						.slice(0, 3)
						.map(([x]) => x);
		const guideIntroDur = Math.min(0.35, duration * 0.25);
		const guideStart = start >= 0.35 ? start - 0.35 : start;
		const guideEnd = start >= 0.35 ? start : start + guideIntroDur;
		return { ...zone, box, tasks, guides, guideStart, guideEnd };
	}

	const names = [
		"Ada",
		"Linus",
		"Grace",
		"Alan",
		"Margaret",
		"Ken",
		"Radia",
		"Guido",
		"Hedy",
		"Tim",
		"Sophie",
		"Bram",
	];
	const colors = [
		"#0875de",
		"#b344bf",
		"#087e67",
		"#e14b31",
		"#7341d5",
		"#a26500",
		"#047a9b",
		"#d82d77",
		"#4253c8",
		"#548021",
		"#b43251",
		"#755441",
	];
	const blue = "#0D99FF";
	const red = "#F24822";

	function line(ctx, x, y, x2, y2, color, weight = 1) {
		ctx.beginPath();
		ctx.moveTo(x, y);
		ctx.lineTo(x2, y2);
		ctx.strokeStyle = color;
		ctx.lineWidth = weight;
		ctx.stroke();
	}
	function label(ctx, x, y, text, color, occupied = null) {
		ctx.font = "600 14px system-ui";
		const w = ctx.measureText(text).width + 16;
		const h = 24;
		let lx = Math.max(RULER_SIZE + 2, Math.min(width - w - 4, x - w / 2));
		let ly = Math.max(RULER_SIZE + 2, Math.min(height - h - 4, y));
		if (occupied) {
			for (let attempt = 0; attempt < 6; attempt++) {
				const collides = occupied.some(
					(r) => lx < r.x + r.w + 4 && lx + w + 4 > r.x && ly < r.y + r.h + 4 && ly + h + 4 > r.y,
				);
				if (!collides) break;
				const dir = attempt % 2 === 0 ? 1 : -1;
				const step = Math.floor(attempt / 2 + 1) * (h + 4);
				ly = Math.max(RULER_SIZE + 2, Math.min(height - h - 4, y + dir * step));
			}
			occupied.push({ x: lx, y: ly, w, h });
		}
		ctx.fillStyle = color;
		ctx.beginPath();
		ctx.roundRect(lx, ly, w, h, 5);
		ctx.fill();
		ctx.fillStyle = "#fff";
		ctx.fillText(text, lx + 8, ly + 17);
	}
	function cursor(ctx, i, x, y, kind, tilt = 0, occupied = null) {
		if (x < 0 || y < 0 || x > width || y > height) return;
		const color = colors[i % colors.length];
		ctx.save();
		ctx.translate(x, y);
		if (tilt) ctx.rotate(tilt);
		if (kind === "rect" || kind === "media") {
			line(ctx, -10, 0, 10, 0, color, 2);
			line(ctx, 0, -10, 0, 10, color, 2);
		} else if (kind === "text") {
			for (const dy of [-10, 10]) line(ctx, -4, dy, 4, dy, color, 2);
			line(ctx, 0, -10, 0, 10, color, 2);
		} else {
			ctx.beginPath();
			ctx.moveTo(0, 0);
			if (kind === "line") {
				ctx.lineTo(4, 15);
				ctx.lineTo(15, 4);
			} else {
				ctx.lineTo(4, 24);
				ctx.lineTo(10, 14);
				ctx.lineTo(22, 11);
			}
			ctx.closePath();
			ctx.fillStyle = color;
			ctx.fill();
			ctx.strokeStyle = "#fff";
			ctx.lineWidth = 1.6;
			ctx.stroke();
		}
		ctx.restore();
		label(
			ctx,
			x + 44,
			y + 20,
			(kind === "duplicate" ? "⌥ " : "") + names[i % names.length],
			color,
			occupied,
		);
	}
	function frame(ctx, x, y, w, h, dashed = false) {
		ctx.save();
		if (dashed && typeof ctx.setLineDash === "function") ctx.setLineDash([5, 4]);
		ctx.fillStyle = "rgba(13,153,255,.08)";
		ctx.fillRect(x, y, w, h);
		ctx.strokeStyle = blue;
		ctx.lineWidth = 1.5;
		ctx.strokeRect(x, y, w, h);
		if (dashed && typeof ctx.setLineDash === "function") ctx.setLineDash([]);
		ctx.fillStyle = "white";
		for (const a of [x, x + w])
			for (const b of [y, y + h]) {
				ctx.fillRect(a - 3, b - 3, 6, 6);
				ctx.strokeRect(a - 3, b - 3, 6, 6);
			}
		ctx.restore();
	}
	function rulers(ctx, view, dark) {
		const ink = dark ? "#ddd" : "#494949";
		ctx.fillStyle = dark ? "#27292d" : "#fff";
		ctx.fillRect(0, 0, width, RULER_SIZE);
		ctx.fillRect(0, 0, RULER_SIZE, height);
		ctx.fillStyle = ink;
		ctx.font = "11px monospace";
		const step = 100 * 2 ** Math.ceil(Math.log2(1 / view.zoom));
		for (const vertical of [false, true]) {
			ctx.save();
			if (vertical) {
				ctx.translate(RULER_SIZE, 0);
				ctx.rotate(Math.PI / 2);
			}
			const size = vertical ? height : width;
			const from = (vertical ? view.y : view.x) - size / 2 / view.zoom;
			for (let i = Math.floor((from * 10) / step); ; i++) {
				const px = ((i * step) / 10 - from) * view.zoom;
				if (px > size) break;
				if (px < RULER_SIZE) continue;
				line(ctx, px, RULER_SIZE, px, i % 10 ? 16 : 10, ink);
				if (i % 10 === 0) ctx.fillText(String((i * step) / 10), px + 3, 12);
			}
			ctx.restore();
		}
	}
	function taskEndAnchor(task) {
		if (task.kind === "duplicate") {
			return { x: task.x + task.w / 2, y: task.y + task.h / 2 };
		}
		if (task.kind === "text" && task.carets?.length) {
			const last = [...task.carets].reverse().find(Boolean);
			if (last) return { x: last.x, y: last.y + last.h * 0.5 };
		}
		if (task.kind === "line") {
			if (task.bezier) return task.bezier.p3;
			if (task.w >= task.h * 3) return { x: task.x + task.w, y: task.y };
			if (task.h >= task.w * 3) return { x: task.x, y: task.y + task.h };
		}
		return { x: task.x + task.w, y: task.y + task.h };
	}
	function taskStartAnchor(task) {
		if (task.kind === "duplicate" && task.master) {
			return { x: task.master.x + task.master.w / 2, y: task.master.y + task.master.h / 2 };
		}
		return { x: task.x, y: task.y };
	}
	function paintTask(task, p, t, ctx, project, z) {
		const { el, w, h, kind, master, refSibling, carets } = task;
		const style = el.style;
		const [x, y] = project(task);
		let a = x;
		let b = y;
		const active = p > 0 && p < 1;
		let alpha = p === 1 ? 1 : 0;
		style.clipPath = task.clip;
		style.scale = task.scale;
		style.translate = task.translate;
		if (active) {
			if (kind === "duplicate" && master) {
				const ref = refSibling ?? master;
				const [mx, my] = project(master);
				const [rx, ry] = project(ref);
				const q = smooth(p);
				const left = mix(mx, x, q);
				const top = mix(my, y, q);
				a = left + (w * z) / 2;
				b = top + (h * z) / 2;
				// Show master outline while dragging and the moving copy box.
				frame(ctx, mx, my, master.w * z, master.h * z, true);
				frame(ctx, left, top, w * z, h * z);
				const horizontal = Math.abs(rx - x) >= Math.abs(ry - y);
				const first = horizontal ? rx : ry;
				const last = horizontal ? left : top;
				const refSize = horizontal ? ref.w : ref.h;
				const start = first + (last > first ? refSize * z : 0);
				const end = last + (last < first ? (horizontal ? w : h) * z : 0);
				const gap = (end - start) * Math.sign(last - first);
				if (gap > 0) {
					const at = (start + end) / 2;
					const rule = (u, v) => (horizontal ? [u, b + v] : [a + v, u]);
					const [sx, sy] = rule(start, 0);
					const [ex, ey] = rule(end, 0);
					line(ctx, sx, sy, ex, ey, red, 1.5);
					for (const [u, dir] of [
						[start, 1],
						[end, -1],
					])
						for (const v of [-4, 4]) {
							const [ax, ay] = rule(u, 0);
							const [bx, by] = rule(u + dir * Math.sign(end - start) * 5, v);
							line(ctx, ax, ay, bx, by, red, 1.5);
						}
					label(
						ctx,
						horizontal ? at : a,
						horizontal ? b - 29 : at - 12,
						Math.round(gap / z) + "px",
						red,
					);
				}
				alpha = clamp((p - 0.85) / 0.15);
			} else if (kind === "text" && p >= 0.15) {
				const q = clamp((p - 0.15) / 0.7);
				const n = Math.floor((carets?.length ?? 0) * q);
				const caret = carets?.[n - 1];
				const dx = caret ? caret.x - task.x : w * q;
				const dy = caret ? caret.y - task.y : 0;
				const ch = caret?.h ?? h;
				alpha = q === 1 || !carets || n ? 1 : 0;
				if (q < 1)
					style.clipPath =
						"polygon(0 0,100% 0,100% " +
						dy +
						"px," +
						dx +
						"px " +
						dy +
						"px," +
						dx +
						"px " +
						(dy + ch) +
						"px,0 " +
						(dy + ch) +
						"px)";
				const scale = task.font >= 36 ? (q < 0.48 ? 18 / task.font : q < 0.75 ? 0.65 : 1) : 1;
				if (scale !== 1) {
					style.scale = String(scale);
					style.translate = ((scale - 1) * w) / 2 + "px " + ((scale - 1) * h) / 2 + "px";
				}
				a = x + dx * z * scale;
				b = y + (dy + ch * 0.5) * z * scale;
				if (Math.floor(t * 2.5) % 2 === 0)
					line(ctx, a, b - (ch * z * scale) / 2, a, b + (ch * z * scale) / 2, blue, 2);
			} else if (kind === "line") {
				if (task.bezier) {
					const { p0, p1, p2, p3 } = task.bezier;
					const sp0 = project(p0);
					const sp1 = project(p1);
					const sp2 = project(p2);
					const sp3 = project(p3);
					const steps = 24;
					const maxStep = Math.max(1, Math.round(steps * p));
					ctx.beginPath();
					ctx.moveTo(sp0[0], sp0[1]);
					let tip = { x: sp0[0], y: sp0[1] };
					for (let s = 1; s <= maxStep; s++) {
						const frac = (s / steps) * Math.min(1, p / (maxStep / steps));
						const pt = cubicPoint(
							{ x: sp0[0], y: sp0[1] },
							{ x: sp1[0], y: sp1[1] },
							{ x: sp2[0], y: sp2[1] },
							{ x: sp3[0], y: sp3[1] },
							Math.min(p, frac),
						);
						ctx.lineTo(pt.x, pt.y);
						tip = pt;
					}
					ctx.strokeStyle = blue;
					ctx.lineWidth = 2;
					ctx.stroke();
					// Control handles & anchor points
					line(ctx, sp0[0], sp0[1], sp1[0], sp1[1], "rgba(13,153,255,.45)", 1);
					line(ctx, tip.x, tip.y, sp2[0], sp2[1], "rgba(13,153,255,.45)", 1);
					frame(ctx, sp0[0] - 2, sp0[1] - 2, 4, 4);
					frame(ctx, tip.x - 2, tip.y - 2, 4, 4);
					a = tip.x;
					b = tip.y;
				} else {
					a = x + w * z * p;
					b = y + h * z * p;
					if (w >= h * 3) b = y;
					if (h >= w * 3) a = x;
					line(ctx, x, y, a, b, blue, 2);
					frame(ctx, x - 2, y - 2, 4, 4);
				}
			} else {
				const split = kind === "text" ? 0.15 : 0.55;
				const q = 1 - (1 - clamp(p / split)) ** 3;
				const r = clamp((p - split) / (1 - split));
				a = x + w * z * q;
				b = y + h * z * q;
				ctx.save();
				ctx.globalAlpha = 1 - r;
				frame(ctx, x, y, a - x, b - y);
				label(ctx, (x + a) / 2, b + 8, Math.round(w * q) + " × " + Math.round(h * q), blue);
				ctx.restore();
				alpha = r;
				if (kind === "media") style.clipPath = "inset(0 0 " + (100 - r * 100) + "% 0)";
			}
		}
		style.opacity = alpha === 1 ? task.opacity : String(alpha * task.alpha);
		return { x: a, y: b, kind: p < 0.15 && kind === "text" ? "rect" : kind };
	}

	// Opt-in only. Keep the actual video in place so the host retains its playback clock.
	function speakerLayer(video, viewport) {
		if (video.parentElement !== viewport)
			throw new Error("CursorSwarm: speaker must be a viewport child");
		const border = document.createElement("div");
		border.setAttribute("aria-hidden", "true");
		border.dataset.swarmSpeakerBorder = "true";
		Object.assign(border.style, {
			position: "absolute",
			pointerEvents: "none",
			zIndex: "4",
			transformOrigin: "0 0",
			outline: "1.5px solid " + blue,
		});
		const tag = document.createElement("span");
		tag.textContent = "◆ Speaker / Cam_01";
		Object.assign(tag.style, {
			position: "absolute",
			bottom: "100%",
			left: "0",
			color: blue,
			whiteSpace: "nowrap",
			paddingBottom: "6px",
			font: "600 13px monospace",
		});
		border.append(tag);
		for (const x of [0, 100])
			for (const y of [0, 100]) {
				const anchor = document.createElement("i");
				Object.assign(anchor.style, {
					position: "absolute",
					width: "6px",
					height: "6px",
					left: x + "%",
					top: y + "%",
					background: "white",
					border: "1px solid " + blue,
					transform: "translate(-50%,-50%)",
				});
				border.append(anchor);
			}
		viewport.append(border);
		Object.assign(video.style, {
			position: "absolute",
			zIndex: "3",
			transformOrigin: "0 0",
			margin: "0",
			maxWidth: "none",
			maxHeight: "none",
		});
		const portrait = height > width;
		const w = width * (portrait ? 0.24 : 0.17);
		const h = (w * height) / width;
		const pad = Math.max(34, Math.min(width, height) * 0.05);
		const safeBottom = height * (portrait ? 0.8 : 0.84);
		const corners = [
			{ x: width - pad - w, y: pad + 10 },
			{ x: pad, y: pad + 10 },
			{ x: width - pad - w, y: safeBottom - h },
			{ x: pad, y: safeBottom - h },
		];
		function plan(scenes, keys) {
			let previous = corners[0];
			return scenes.map((scene) => {
				// Evaluate overlap at entry, midpoint, and late phase to avoid hiding mid-zone content.
				const sampleTimes = [
					scene.start,
					scene.start + scene.duration * 0.5,
					scene.start + scene.duration * 0.85,
				];
				const score = (corner) => {
					let cost = corner === previous ? 0 : w * h * 0.12;
					for (const sampleT of sampleTimes) {
						const view = cameraAt(keys, sampleT);
						for (const task of scene.tasks) {
							if (task.w * task.h >= scene.box.w * scene.box.h * 0.95 && task.kind === "rect")
								continue;
							const x = (task.x - view.x) * view.zoom + width / 2;
							const y = (task.y - view.y) * view.zoom + height / 2;
							const overlapX =
								Math.min(x + task.w * view.zoom, corner.x + w + 12) - Math.max(x, corner.x - 12);
							const overlapY =
								Math.min(y + task.h * view.zoom, corner.y + h + 12) - Math.max(y, corner.y - 28);
							cost +=
								(Math.max(0, overlapX) * Math.max(0, overlapY) * (task.kind === "text" ? 4 : 1)) /
								sampleTimes.length;
						}
					}
					return cost;
				};
				const demo = scene.speaker === "demo";
				if (!demo) previous = [...corners].sort((a, b) => score(a) - score(b))[0];
				return {
					at: scene.start,
					...previous,
					zoom: 1,
					transition: Math.min(0.45, scene.cameraTransitionSec ?? 0.45),
					demo,
				};
			});
		}
		function draw(t, poses, scale, dx, dy, hidden = false, bridgeSpeakerMode = null) {
			if (!poses.length) return;
			const demo = (poses.filter((p) => p.at <= t).at(-1) ?? poses[0]).demo;
			const pos = cameraAt(poses, t);
			const style = {
				left: dx + (demo ? 0 : pos.x) * scale + "px",
				top: dy + (demo ? 0 : pos.y) * scale + "px",
				width: (demo ? width : w) + "px",
				height: (demo ? height : h) + "px",
				transform: "scale(" + scale + ")",
			};
			// When a transition bridge owns the speaker (hidden or fullscreen-demo),
			// hide the PiP border chrome and avoid clobbering the bridge's video layout.
			if (bridgeSpeakerMode && bridgeSpeakerMode !== "pip") {
				border.style.display = "none";
				return;
			}
			Object.assign(video.style, style, {
				objectFit: "contain",
				background: "#111",
				visibility: hidden ? "hidden" : "",
			});
			Object.assign(border.style, style, { display: demo || hidden ? "none" : "block" });
		}
		function setBorderHidden(hide) {
			if (hide) border.style.display = "none";
		}
		return { plan, draw, setBorderHidden, video };
	}

	function audioEvents(scenes, keys, volume) {
		if (!volume) return [];
		const events = [];
		function emit(timeSec, kind, x, pitchHz, gain) {
			if (!Number.isFinite(timeSec) || timeSec < 0) return;
			const view = cameraAt(keys, timeSec);
			const pan = Math.min(0.7, Math.max(-0.7, (((x - view.x) * view.zoom) / width) * 1.4));
			events.push({ timeSec, kind, pan, pitchHz, volume: gain * volume });
		}
		const pitches = [329.63, 369.99, 415.3, 493.88, 554.37, 659.25, 739.99, 830.61];
		for (const scene of scenes) {
			if (scene.speaker === "demo") continue;
			let finish = scene.start;
			const guideSet = scene.guides;
			for (const task of scene.tasks) {
				const span = task.end - task.start;
				if (span <= 0) continue;
				finish = Math.max(finish, task.end);
				const x = task.x + task.w / 2;
				if (task.kind === "text") {
					const chars = task.chars ?? segmentGraphemes(task.el.textContent || "");
					const count = chars.length;
					for (let i = 1; i <= count; i++) {
						const ch = chars[i - 1];
						const isSpace = ch === " " || ch === "\u3000" || ch === "\t";
						const time = task.start + span * (0.15 + (0.7 * i) / count);
						emit(
							time,
							"keyClick",
							task.carets?.[i - 1]?.x ?? x,
							isSpace ? 135 : 225,
							isSpace ? 0.36 : 0.42,
						);
					}
				} else if (task.kind === "line" || task.kind === "duplicate") {
					emit(task.end, "guideSnap", x, 1800, 0.36);
				} else {
					const size = Math.sqrt((task.w * task.h) / (width * height));
					const pitch = pitches[Math.round(7 * (1 - clamp(size * 2)))];
					emit(Math.round((task.start + 0.55 * span) * 4) / 4, "glassNote", x, pitch, 0.35);
					if (guideSet.some((edge) => Math.abs(edge - task.x) <= 2)) {
						emit(task.start + 0.55 * span, "guideSnap", task.x, 1850, 0.28);
					}
				}
			}
			for (const edge of scene.guides) emit(scene.guideEnd, "guideSnap", edge, 1800, 0.38);
			if (scene.tasks.length)
				emit(finish + 0.045, "chordResolve", scene.box.x + scene.box.w / 2, 329.63, 0.42);
		}
		events.sort((a, b) => a.timeSec - b.timeSec);
		const filtered = [];
		let lastClick = -1;
		for (const event of events) {
			if (event.timeSec - (filtered.at(-1)?.timeSec ?? -1) < 0.018) continue;
			if (event.kind === "keyClick") {
				if (event.timeSec - lastClick < 0.064) continue;
				lastClick = event.timeSec;
			}
			filtered.push(event);
		}
		return filtered;
	}

	function createStage(options) {
		const viewport = element(options.viewport);
		const world = element(options.canvas);
		if (world.parentElement !== viewport)
			throw new Error("CursorSwarm: canvas must be a direct child of viewport");
		const dark = options.theme === "dark";
		if (!getComputedStyle(viewport).position || getComputedStyle(viewport).position === "static")
			viewport.style.position = "relative";
		viewport.style.overflow = "hidden";
		viewport.style.backgroundColor = dark
			? "#16181D"
			: !options.theme || options.theme === "paper"
				? "#F6F5F1"
				: options.theme;
		Object.assign(world.style, {
			position: "absolute",
			left: "0",
			top: "0",
			width: width + "px",
			height: height + "px",
			transformOrigin: "0 0",
			transform: "none",
		});
		const visibility = world.style.visibility;
		world.style.visibility = "hidden";
		const overlay = document.createElement("canvas");
		overlay.width = width;
		overlay.height = height;
		overlay.setAttribute("aria-hidden", "true");
		overlay.dataset.swarmOverlay = "true";
		Object.assign(overlay.style, {
			position: "absolute",
			inset: "0",
			width: "100%",
			height: "100%",
			pointerEvents: "none",
		});
		viewport.append(overlay);
		const ctx = overlay.getContext("2d");
		if (!ctx) throw new Error("CursorSwarm: Canvas 2D unavailable");
		const configs = [];
		const manual = [];
		const speaker = options.speaker ? speakerLayer(element(options.speaker), viewport) : null;
		let scenes;
		let keys;
		let poses;
		let lastTime = 0;
		let events = [];
		let diagnostics = [];
		let previousTime = null;
		let ready = false;
		let captureFlags = null;
		let bridgeState = null;

		function prepare() {
			diagnostics = [];
			const origin = world.getBoundingClientRect();
			const totalDuration =
				typeof window.ZakiVFX.getDuration === "function" ? window.ZakiVFX.getDuration() : 0;
			scenes = configs
				.map((zone) => scan(zone, origin, diagnostics, totalDuration))
				.sort((a, b) => a.start - b.start);
			for (let i = 1; i < scenes.length; i++) {
				const prev = scenes[i - 1];
				const curr = scenes[i];
				if (prev.start + prev.duration > curr.start + 1e-4) {
					diagnostics.push({
						code: "zone_overlap",
						severity: "warning",
						zoneId: curr.id,
						message: `Zone "${prev.id}" ends at ${(prev.start + prev.duration).toFixed(2)}s, overlapping "${curr.id}" starting at ${curr.start.toFixed(2)}s.`,
					});
				}
			}
			keys = scenes.map(({ start, box, cameraZoom, cameraTransitionSec }) => ({
				at: start,
				x: box.x + box.w / 2,
				y: box.y + box.h / 2,
				zoom:
					cameraZoom ??
					Math.min(1, (width * 0.9) / (box.w || width), (height * 0.9) / (box.h || height)),
				transition: cameraTransitionSec ?? 0.65,
			}));
			for (const key of manual) {
				const index = keys.findIndex((k) => k.at === key.at);
				if (index === -1) keys.push(key);
				else keys[index] = key;
			}
			keys.sort((a, b) => a.at - b.at);
			if (!keys.length) keys.push({ at: 0, x: width / 2, y: height / 2, zoom: 1 });
			poses = speaker?.plan(scenes, keys);
			events = audioEvents(
				scenes,
				keys,
				options.sound === false ? 0 : clamp(options.soundVolume ?? 0.22),
			);
		}

		function evalPointerBetween(i, t, prev, next, finish, project) {
			const angle = i * 2.4 + t * 0.66;
			const orbit = {
				x: width * (0.5 + 0.36 * Math.cos(angle)),
				y: height * (0.5 + 0.32 * Math.sin(angle * 1.6)),
			};
			const [x, y] = prev ? project(taskEndAnchor(prev)) : [orbit.x, orbit.y];
			if (next) {
				const [a, b] = project(taskStartAnchor(next));
				const span = Math.max(0.05, Math.min(0.55, next.start - (prev?.end ?? next.start - 0.55)));
				const q = smooth(clamp(1 - (next.start - t) / span));
				if (prev || next.start - t < 0.65) {
					return { x: mix(x, a, q), y: mix(y, b, q) + 4 * q * (1 - q) * next.arc };
				}
			} else if (options.finaleFlocking !== false && prev) {
				const q = smooth(clamp((t - Math.max(prev.end, finish - 0.65)) / 0.65));
				return { x: mix(x, orbit.x, q), y: mix(y, orbit.y, q) };
			}
			return null;
		}

		function render(t) {
			lastTime = t;
			if (!ready) return;
			if (!scenes) prepare();
			const video = window.ZakiVFX.getVideo();
			if (
				window.ZakiVFX.mode !== "export" &&
				video &&
				!video.paused &&
				!video.seeking &&
				!video.muted &&
				previousTime !== null &&
				t > previousTime &&
				t - previousTime < 0.18
			) {
				let lo = 0;
				let hi = events.length;
				while (lo < hi) {
					const mid = (lo + hi) >>> 1;
					if (events[mid].timeSec <= previousTime) lo = mid + 1;
					else hi = mid;
				}
				for (let i = lo; i < events.length && events[i].timeSec <= t; i++) {
					window.ZakiVFX.sfx.playSwarm(events[i], video.volume);
				}
			}
			previousTime = video?.seeking ? null : t;
			const view = cameraAt(keys, t);
			const z = view.zoom;
			const scale = Math.min(viewport.clientWidth / width, viewport.clientHeight / height) || 1;
			const tx = width / 2 - view.x * z;
			const ty = height / 2 - view.y * z;
			const dx = (viewport.clientWidth - width * scale) / 2;
			const dy = (viewport.clientHeight - height * scale) / 2;
			Object.assign(overlay.style, {
				width: width * scale + "px",
				height: height * scale + "px",
				left: dx + "px",
				top: dy + "px",
			});
			world.style.transform =
				"translate3d(" +
				(dx + tx * scale) +
				"px," +
				(dy + ty * scale) +
				"px,0) scale(" +
				z * scale +
				")";
			const project = (point) => [point.x * z + tx, point.y * z + ty];
			const hideSpeaker =
				Boolean(captureFlags?.excludeSpeaker) ||
				Boolean(bridgeState && bridgeState.speakerMode !== "pip");
			const bridgeCanvasOpacity =
				bridgeState && Number.isFinite(bridgeState.canvasOpacity) ? bridgeState.canvasOpacity : 1;
			overlay.style.opacity = String(bridgeCanvasOpacity);
			overlay.style.visibility = bridgeCanvasOpacity > 0.001 ? "visible" : "hidden";
			const hideCursors = Boolean(captureFlags?.excludeCursors) || bridgeCanvasOpacity <= 0.001;
			const hideRulers = Boolean(captureFlags?.excludeRulers) || bridgeCanvasOpacity <= 0.001;
			speaker?.draw(t, poses, scale, dx, dy, hideSpeaker, bridgeState?.speakerMode ?? null);
			ctx.clearRect(0, 0, width, height);
			const pointers = new Map();
			const before = new Map();
			const after = new Map();
			for (const scene of scenes) {
				const { tasks, guides, start, duration, guideStart, guideEnd } = scene;
				if (!hideRulers && t >= guideStart && t < start + duration) {
					const introSpan = Math.max(0.05, guideEnd - guideStart);
					const q = smooth(clamp((t - guideStart) / introSpan));
					for (const [i, edge] of guides.entries()) {
						const x = edge * z + tx;
						// Snap flash highlight when a guide locks in or a task aligns to it.
						const flash = t >= guideEnd && t - guideEnd < 0.14 ? 1 - (t - guideEnd) / 0.14 : 0;
						line(ctx, x, 0, x, height * q, red, flash > 0 ? 1 + flash * 1.5 : 1);
						if (q < 1) pointers.set(i, { x, y: height * q, tilt: 0 });
					}
				}
				for (const task of tasks) {
					const p =
						t >= task.end ? 1 : t < task.start ? 0 : (t - task.start) / (task.end - task.start);
					// Endpoint writes can be skipped; never use the previous pose to compute time.
					const point =
						p === task.painted && (p === 0 || p === 1)
							? null
							: paintTask(task, p, t, ctx, project, z);
					task.painted = p;
					if (p > 0 && p < 1) {
						pointers.set(task.agent, { ...point, tilt: 0 });
					} else if (p === 1) {
						if ((before.get(task.agent)?.end ?? -1) < task.end) before.set(task.agent, task);
					} else if ((after.get(task.agent)?.start ?? Infinity) > task.start) {
						after.set(task.agent, task);
					}
				}
			}
			if (options.showRulers !== false && !hideRulers) rulers(ctx, view, dark);
			if (!hideCursors) {
				const finish = Math.max(0, ...scenes.map((scene) => scene.start + scene.duration));
				for (const i of new Set([...before.keys(), ...after.keys()])) {
					if (pointers.has(i)) continue;
					const prev = before.get(i);
					const next = after.get(i);
					const pos = evalPointerBetween(i, t, prev, next, finish, project);
					if (pos) {
						const prevPos = evalPointerBetween(
							i,
							Math.max(0, t - 0.016),
							prev,
							next,
							finish,
							project,
						);
						const vx = prevPos ? (pos.x - prevPos.x) / 0.016 : 0;
						const tilt = Math.max(-0.22, Math.min(0.22, vx / 900));
						pointers.set(i, { x: pos.x, y: pos.y, tilt });
					}
				}
				const occupied = [];
				for (const [i, p] of pointers) cursor(ctx, i, p.x, p.y, p.kind, p.tilt || 0, occupied);
			}
		}

		function assertOpen() {
			if (scenes) throw new Error("CursorSwarm: configure before first render");
		}
		function validZoom(value) {
			return Number.isFinite(value) && value >= 0.01 && value <= 100;
		}
		const stage = {
			addZone(config) {
				assertOpen();
				const root = element(config.target);
				if (
					!world.contains(root) ||
					root === world ||
					!config.id ||
					configs.some((z) => z.id === config.id || z.root.contains(root) || root.contains(z.root))
				)
					throw new Error("CursorSwarm: zones must be distinct descendants");
				if (
					!Number.isFinite(config.start) ||
					config.start < 0 ||
					!Number.isFinite(config.duration) ||
					config.duration <= 0 ||
					!validZoom(config.cameraZoom ?? 1) ||
					!Number.isFinite(config.cameraTransitionSec ?? 0) ||
					!Number.isFinite(config.agents ?? 8)
				)
					throw new Error("CursorSwarm: invalid zone timing or zoom");
				configs.push({ ...config, root });
				return stage;
			},
			addCameraKeyframe(at, view) {
				assertOpen();
				if (
					![at, view.x, view.y, view.transitionSec ?? 0].every(Number.isFinite) ||
					at < 0 ||
					!validZoom(view.zoom)
				)
					throw new Error("CursorSwarm: invalid keyframe");
				manual.push({ ...view, at, transition: view.transitionSec ?? 0.65 });
				return stage;
			},
			render,
			getAudioEvents: () => events.map((event) => ({ ...event })),
			getDiagnostics: (storyboard) => {
				if (!scenes) prepare();
				const list = diagnostics.map((d) => ({ ...d }));
				if (storyboard && Array.isArray(storyboard.beats)) {
					const byZone = new Map(scenes.map((s) => [s.id, s]));
					const allTasksById = new Map();
					for (const s of scenes) {
						for (const task of s.tasks) {
							if (task.el.id) allTasksById.set(task.el.id, { zone: s, task });
						}
					}
					for (const [idx, beat] of storyboard.beats.entries()) {
						if (!beat || typeof beat !== "object") continue;
						const zId = beat.zoneId;
						const tId = beat.targetId;
						const peakSec = Number(beat.peakSec);
						const isHold =
							typeof beat.motion === "string" && beat.motion.trim().toLowerCase() === "hold";
						const explicitSeverity = isHold ? "warning" : "error";
						if (zId && !byZone.has(zId)) {
							list.push({
								code: "storyboard_zone_missing",
								severity: explicitSeverity,
								zoneId: zId,
								message: `Storyboard beats[${idx}] references zoneId "${zId}", which is not registered on stage.`,
							});
						}
						if (tId) {
							const bound = allTasksById.get(tId);
							if (!bound) {
								list.push({
									code: "storyboard_target_missing",
									severity: explicitSeverity,
									zoneId: zId,
									elementId: tId,
									message: `Storyboard beats[${idx}] targetId "${tId}" was not found in any registered zone.`,
								});
							} else {
								if (zId && bound.zone.id !== zId) {
									list.push({
										code: "storyboard_target_wrong_zone",
										severity: explicitSeverity,
										zoneId: zId,
										elementId: tId,
										message: `Storyboard beats[${idx}] targetId "${tId}" belongs to zone "${bound.zone.id}", not "${zId}".`,
									});
								}
								if (Number.isFinite(peakSec)) {
									if (bound.task.peakSec === null) {
										list.push({
											code: "storyboard_peak_unmapped",
											severity: "warning",
											zoneId: bound.zone.id,
											elementId: tId,
											message: `Element "${tId}" is missing data-peak or beat binding for storyboard peakSec=${peakSec}s.`,
										});
									} else if (Math.abs(bound.task.peakSec - peakSec) > 0.15) {
										list.push({
											code: "storyboard_peak_drift",
											severity: "error",
											zoneId: bound.zone.id,
											elementId: tId,
											message: `Element "${tId}" peak (${bound.task.peakSec.toFixed(2)}s) drifted from storyboard peakSec (${peakSec.toFixed(2)}s).`,
										});
									} else if (bound.task.effectiveVisibleAt > peakSec + 0.15) {
										list.push({
											code: "ancestor_occludes_peak",
											severity: "error",
											zoneId: bound.zone.id,
											elementId: tId,
											message: `Element "${tId}" is not visible until ${bound.task.effectiveVisibleAt.toFixed(2)}s (after storyboard peakSec=${peakSec.toFixed(2)}s).`,
										});
									}
								}
							}
						} else if (zId && byZone.has(zId) && Number.isFinite(peakSec)) {
							const zone = byZone.get(zId);
							const hasMatchingPeak = zone.tasks.some(
								(tk) => tk.peakSec !== null && Math.abs(tk.peakSec - peakSec) <= 0.25,
							);
							if (!hasMatchingPeak && zone.tasks.length > 0) {
								list.push({
									code: "storyboard_peak_unmapped",
									severity: "warning",
									zoneId: zId,
									message: `Zone "${zId}" has no element data-peak aligned near storyboard beats[${idx}] peakSec=${peakSec}s.`,
								});
							}
						} else if (!zId && !tId && Number.isFinite(peakSec)) {
							// Both zoneId and targetId omitted: allow intentional hold/demo beats,
							// otherwise warn if an active construction zone has no peak near beat.peakSec.
							const isHold =
								typeof beat.motion === "string" && beat.motion.trim().toLowerCase() === "hold";
							const activeZone = scenes.find(
								(s) =>
									s.speaker !== "demo" && peakSec >= s.start && peakSec <= s.start + s.duration,
							);
							if (!isHold && activeZone && activeZone.tasks.length > 0) {
								const hasNearPeak = activeZone.tasks.some(
									(tk) => tk.peakSec !== null && Math.abs(tk.peakSec - peakSec) <= 0.35,
								);
								if (!hasNearPeak) {
									list.push({
										code: "storyboard_peak_unmapped",
										severity: "warning",
										zoneId: activeZone.id,
										message: `Storyboard beats[${idx}] (peakSec=${peakSec}s) omits zoneId/targetId and zone "${activeZone.id}" has no aligned data-peak.`,
									});
								}
							}
						}
					}
				}
				return list;
			},
			applyStoryboard(storyboard) {
				assertOpen();
				if (!storyboard || !Array.isArray(storyboard.beats)) return stage;
				for (const beat of storyboard.beats) {
					if (!beat?.targetId || !Number.isFinite(beat.peakSec)) continue;
					const cfg = beat.zoneId
						? configs.find((z) => z.id === beat.zoneId)
						: configs.find((z) => {
								const el = document.getElementById(beat.targetId);
								return el && z.root.contains(el);
							});
					if (cfg) {
						if (!Array.isArray(cfg.beats)) cfg.beats = [];
						cfg.beats.push({
							targetId: beat.targetId,
							startSec: beat.startSec,
							peakSec: beat.peakSec,
							endSec: beat.endSec,
						});
					}
				}
				return stage;
			},
			getZoneBounds(zoneId) {
				if (!scenes) prepare();
				const found = scenes.find((s) => s.id === zoneId);
				if (!found) return null;
				return { ...found.box, start: found.start, duration: found.duration };
			},
			getCameraAt(t) {
				if (!scenes) prepare();
				return { ...cameraAt(keys, t) };
			},
			setCaptureMode(flags) {
				captureFlags = flags ? { ...flags } : null;
				if (ready) render(lastTime);
			},
			hasSpeaker(el) {
				return Boolean(el && speaker && speaker.video === el);
			},
			setBridgeState(state, t) {
				bridgeState = state ? { ...state } : null;
				if (Number.isFinite(t)) lastTime = Number(t);
				const canvasOpacity =
					bridgeState && Number.isFinite(bridgeState.canvasOpacity) ? bridgeState.canvasOpacity : 1;
				overlay.style.opacity = String(canvasOpacity);
				overlay.style.visibility = canvasOpacity > 0.001 ? "visible" : "hidden";
				if (bridgeState && bridgeState.speakerMode !== "pip") {
					speaker?.setBorderHidden(true);
				} else if (ready) {
					render(lastTime);
				}
			},
		};

		// Measure only once, without camera transforms, after fonts and image sizes settle.
		stage.ready = Promise.resolve().then(async () => {
			world.getBoundingClientRect();
			await Promise.all([
				document.fonts?.ready?.catch?.(() => undefined),
				...Array.from(world.querySelectorAll("img"), (img) =>
					img.decode?.().catch(() => undefined),
				),
			]);
			ready = true;
			render(lastTime);
			world.style.visibility = visibility;
		});
		pending.push(stage.ready);
		stages.push(stage);
		return stage;
	}
	const pending = [];
	const stages = [];
	window.__zakiCollectSfxEvents = async () => {
		await Promise.all(pending);
		return stages.flatMap((stage) => stage.getAudioEvents()).sort((a, b) => a.timeSec - b.timeSec);
	};
	window.__zakiCollectSwarmDiagnostics = async (storyboard) => {
		await Promise.all(pending);
		return stages.flatMap((stage) => stage.getDiagnostics(storyboard));
	};
	window.__zakiSetSwarmCaptureMode = (flags) => {
		for (const stage of stages) stage.setCaptureMode(flags);
		return true;
	};
	window.__zakiSetSwarmBridgeState = (state, t) => {
		for (const stage of stages) stage.setBridgeState(state, t);
		return true;
	};
	window.__zakiIsSwarmSpeaker = (el) => stages.some((stage) => stage.hasSpeaker(el));
	window.__zakiGetSwarmZoneGeometry = (zoneId, t) => {
		for (const stage of stages) {
			const bounds = stage.getZoneBounds(zoneId);
			if (bounds) {
				return { bounds, camera: stage.getCameraAt(t) };
			}
		}
		return null;
	};
	return { createStage, ready: () => Promise.all(pending) };
})();
