// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
	buildMotionGraphicShadowMarkup,
	interpolateMotionGraphicTemplate,
	sanitizeMotionGraphicCss,
	sanitizeMotionGraphicHtml,
	syncMotionGraphicTimeline,
} from "./engine";

describe("HTML/CSS/SVG motion-graphics engine", () => {
	it("sanitizes dangerous tags and inline event handlers while keeping SVG", () => {
		const raw = `<div onclick="alert(1)"><script>evil()</script><svg viewBox="0 0 24 24"><path d="M0 0h24"/></svg></div>`;
		const clean = sanitizeMotionGraphicHtml(raw);
		expect(clean).not.toContain("<script");
		expect(clean).not.toContain("onclick");
		expect(clean).toContain("<svg");
		expect(clean).toContain("<path");
	});

	it("blocks active SVG, external resources and encoded attribute URLs", () => {
		const clean = sanitizeMotionGraphicHtml(`
			<div style="background: url(https://bad.test/bg)"></div>
			<svg onload="bad()"><foreignObject><iframe src="data:text/html,bad"></iframe></foreignObject>
			<use href="data:text/html,bad"/><use xlink:href="java&#x73;cript:bad()"/>
			<animate attributeName="href" to="bad"/><set attributeName="href" to="bad"/>
			<path fill="url(#gradient)"/><use href="#art"/></svg>`);
		expect(clean).not.toMatch(/bad|foreignObject|animate|<set|onload/i);
		expect(clean).toContain("url(#gradient)");
		expect(clean).toContain('href="#art"');
	});

	it("rejects external CSS resources and declaration escapes in prop values", () => {
		const { css } = buildMotionGraphicShadowMarkup({
			title: "Test",
			html: "",
			css: ".a { color: {{x}}; background: url(//bad.test); mask: url(#local); }",
			props: [{ key: "x", label: "x", kind: "text", value: "red; } .bad { opacity: 0" }],
		});
		expect(css).not.toContain("bad");
		expect(css).toContain("url(#local)");
	});

	it("strips @import and javascript: from CSS", () => {
		const clean = sanitizeMotionGraphicCss(
			`@import url('https://evil.test/a.css'); .card { background: url(javascript:alert(1)); color: #fff; }`,
		);
		expect(clean).not.toContain("@import");
		expect(clean).not.toContain("javascript:");
		expect(clean).toContain("color: #fff;");
	});

	it("interpolates props safely into HTML (escaped) and CSS (raw) plus CSS variables", () => {
		const markup = buildMotionGraphicShadowMarkup({
			title: "Intro",
			html: `<div class="card">{{headline}}</div>`,
			css: `.card { border-color: {{accent}}; }`,
			props: [
				{ key: "headline", label: "Headline", kind: "text", value: "A <B> & C" },
				{ key: "accent", label: "Accent", kind: "color", value: "#22C55E" },
			],
		});
		expect(markup.html).toContain("A &lt;B&gt; &amp; C");
		expect(markup.css).toContain("border-color: #22C55E;");
		expect(markup.css).toContain("--prop-accent: #22C55E;");
		expect(interpolateMotionGraphicTemplate("{{unknown}}", [], "html")).toBe("{{unknown}}");
	});

	it("locks Web Animations and time CSS variables to virtual playback time", () => {
		const setProperty = vi.fn();
		const host = { style: { setProperty } } as unknown as HTMLElement;
		const anim = { playState: "running", currentTime: 0, pause: vi.fn() };
		const shadow = { getAnimations: vi.fn(() => [anim]) } as unknown as ShadowRoot;

		syncMotionGraphicTimeline(host, shadow, 2500, 1000, 4000);

		expect(setProperty).toHaveBeenCalledWith("--ms", "1500");
		expect(setProperty).toHaveBeenCalledWith("--t", "1.5000");
		expect(setProperty).toHaveBeenCalledWith("--duration", "3.0000");
		expect(setProperty).toHaveBeenCalledWith("--progress", "0.50000");
		expect(anim.pause).toHaveBeenCalledTimes(1);
		expect(anim.currentTime).toBe(1500);
	});
});
