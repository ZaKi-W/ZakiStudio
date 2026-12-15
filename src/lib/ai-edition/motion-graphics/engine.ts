// Free-form HTML + CSS + SVG Motion Graphics runtime engine.
//
// Zero hardcoded visual presets: the AI designs bespoke HTML/SVG/CSS for every
// shot (like Remotion), rendered inside an isolated Shadow DOM container.
// Every CSS `@keyframes` animation is locked to the exact video playhead via
// the Web Animations API (`shadowRoot.getAnimations()`), and `--t`, `--ms`,
// `--duration`, `--progress` CSS variables are updated on every frame.

export interface MotionGraphicPropDef {
	key: string;
	label: string;
	kind: "text" | "number" | "color" | "boolean";
	value: string | number | boolean;
	min?: number;
	max?: number;
	step?: number;
}

export interface MotionGraphicData {
	title: string;
	html: string;
	css: string;
	props: MotionGraphicPropDef[];
	preset?: string;
}

const FONT_STACK =
	'"PingFang SC", "SF Pro Display", "Hiragino Sans GB", "Microsoft YaHei", Inter, system-ui, sans-serif';

function escapeHtml(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

const presentationTags = new Set(
	(
		"div span p b strong em i small sub sup br h1 h2 h3 h4 h5 h6 ul ol li section article header footer " +
		"svg g defs symbol use path rect circle ellipse line polyline polygon text tspan textpath " +
		"lineargradient radialgradient stop clippath mask pattern marker filter fegaussianblur " +
		"fedropshadow feoffset fecolormatrix femerge femergenode feblend feflood fecomposite title desc"
	).split(" "),
);
const fragment = /^#[\w.-]+$/;
const localUrl = /url\(\s*(['"]?)#[\w.-]+\1\s*\)/gi;

// Keep fragment references to SVG gradients, masks and filters, never network or data URLs.
// Reject escapes instead of trying to normalize arbitrary CSS identifiers.
function unsafeCss(value: string): boolean {
	return /\\|<\/|@import|(?:url|image-set|image|src|expression)\s*\(|(?:javascript|vbscript|data|https?|file|blob)\s*:|behavior\s*:/i.test(
		value.replace(localUrl, "none"),
	);
}

export function sanitizeMotionGraphicCss(css: string): string {
	const clean = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@import\b[^;]*;?/gi, "");
	// Drop offending declarations while retaining unrelated animation and layout rules.
	const filtered = clean.replace(/[^{};]+/g, (part) => (unsafeCss(part) ? "" : part));
	return unsafeCss(filtered) ? "" : filtered;
}

/** Parse in an inert template so browser-decoded attributes are inspected before mounting. */
export function sanitizeMotionGraphicHtml(html: string): string {
	const template = document.createElement("template");
	template.innerHTML = html;
	for (const el of template.content.querySelectorAll("*")) {
		if (!presentationTags.has(el.localName.toLowerCase())) {
			el.remove();
			continue;
		}
		for (const { name, value } of Array.from(el.attributes)) {
			const attr = name.toLowerCase();
			if (
				/^(?:on|src|is$|autofocus$|tabindex$|contenteditable$|ping$|background$)/.test(attr) ||
				(attr.endsWith("href") && !fragment.test(value)) ||
				unsafeCss(value.replace(/\/\*[\s\S]*?\*\//g, ""))
			) {
				el.removeAttribute(name);
			}
		}
	}
	return template.innerHTML;
}

function cssPropValue(value: MotionGraphicPropDef["value"]): string {
	const raw = String(value);
	return /[;{}<>\\]|\/\*/.test(raw) || unsafeCss(raw) ? "" : raw;
}

/**
 * Interpolates `{{propKey}}` placeholders inside HTML or CSS.
 * HTML values are escaped so user edits in the inspector never break markup.
 */
export function interpolateMotionGraphicTemplate(
	template: string,
	props: MotionGraphicPropDef[],
	mode: "html" | "css",
): string {
	if (!template || props.length === 0) return template;
	const byKey = new Map<string, string>();
	for (const p of props) {
		const raw = String(p.value);
		byKey.set(p.key, mode === "html" ? escapeHtml(raw) : cssPropValue(raw));
	}
	return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, key: string) => {
		return byKey.has(key) ? (byKey.get(key) ?? "") : match;
	});
}

/** Builds the `:host` custom property declarations for every declared prop. */
function buildPropCssVars(props: MotionGraphicPropDef[]): string {
	return props
		.map((p) => {
			const safeKey = p.key.replace(/[^a-zA-Z0-9_-]/g, "");
			if (!safeKey) return "";
			return `--prop-${safeKey}: ${cssPropValue(p.value)};`;
		})
		.filter(Boolean)
		.join("\n");
}

/**
 * Builds the complete Shadow DOM stylesheet + sanitized HTML/SVG body for a
 * Motion Graphic overlay.
 */
export function buildMotionGraphicShadowMarkup(data: MotionGraphicData): {
	css: string;
	html: string;
} {
	const propVars = buildPropCssVars(data.props ?? []);
	const rawHtml = data.html?.trim()
		? data.html
		: `<div class="mg-fallback">${escapeHtml(data.title || "Motion Graphic")}</div>`;
	const rawCss = data.css ?? "";

	const interpolatedHtml = interpolateMotionGraphicTemplate(rawHtml, data.props ?? [], "html");
	const interpolatedCss = interpolateMotionGraphicTemplate(rawCss, data.props ?? [], "css");

	const baseCss = `
:host {
	display: block;
	width: 100%;
	height: 100%;
	box-sizing: border-box;
	container-type: size;
	font-family: ${FONT_STACK};
	color: #ffffff;
	pointer-events: none;
	user-select: none;
	--t: 0;
	--ms: 0;
	--duration: 1;
	--progress: 0;
	${propVars}
}
*, *::before, *::after {
	box-sizing: border-box;
}
.mg-stage {
	position: relative;
	width: 100%;
	height: 100%;
	display: flex;
	align-items: center;
	justify-content: center;
}
.mg-fallback {
	padding: 12px 18px;
	border-radius: 12px;
	background: rgba(15, 20, 32, 0.88);
	border: 1px solid rgba(255, 255, 255, 0.16);
	font-size: clamp(12px, 14cqh, 28px);
	font-weight: 700;
}
`;

	return {
		css: `${baseCss}\n${sanitizeMotionGraphicCss(interpolatedCss)}`,
		html: sanitizeMotionGraphicHtml(interpolatedHtml),
	};
}

/**
 * Synchronizes a Motion Graphic Shadow DOM host to an exact virtual-timeline
 * timestamp: updates CSS time variables (`--t`, `--ms`, `--duration`, `--progress`)
 * AND seeks every CSS animation inside the shadow root to `localTimeMs` so
 * playback, pause, and timeline scrubbing are 100% frame-accurate.
 */
export function syncMotionGraphicTimeline(
	host: HTMLElement,
	shadowRoot: ShadowRoot,
	virtualTimeMs: number,
	startMs: number,
	endMs: number,
): void {
	const durationMs = Math.max(1, endMs - startMs);
	const localTimeMs = Math.max(0, Math.min(durationMs, virtualTimeMs - startMs));
	const progress = localTimeMs / durationMs;

	host.style.setProperty("--ms", String(Math.round(localTimeMs)));
	host.style.setProperty("--t", (localTimeMs / 1000).toFixed(4));
	host.style.setProperty("--duration", (durationMs / 1000).toFixed(4));
	host.style.setProperty("--progress", progress.toFixed(5));

	if (typeof shadowRoot.getAnimations === "function") {
		const animations = shadowRoot.getAnimations();
		for (const anim of animations) {
			if (anim.playState !== "paused") {
				anim.pause();
			}
			anim.currentTime = localTimeMs;
		}
	}
}
