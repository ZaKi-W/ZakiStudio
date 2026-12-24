// Lightweight, XSS-safe Markdown renderer tailored for the AI VFX Director chat.
// Supports headings, lists, fenced code, bold, inline code, clickable workspace
// file links (`[scene.html](output/scene.html)`), and clickable video timestamps
// (`0:12`, `01:25`, `5–12 秒`, `第 8 秒`) that seek the stage preview directly.

import { FileCode2 } from "lucide-react";
import type { ReactNode } from "react";
import styles from "./VfxPackagingStage.module.css";

interface VfxChatMarkdownProps {
	content: string;
	onSeekTime?: (seconds: number) => void;
	onOpenWorkspace?: () => void;
}

const INLINE_TOKEN_RE =
	/(\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|`[^`]+`|\b\d{1,2}:\d{2}(?:\.\d+)?\b|(?:第\s*)?\d+(?:\.\d+)?\s*(?:[-–—~]\s*\d+(?:\.\d+)?\s*)?秒)/g;

function parseTimestampSec(token: string): number | null {
	const colonMatch = /^(\d{1,2}):(\d{2}(?:\.\d+)?)$/.exec(token.trim());
	if (colonMatch) {
		const mins = Number(colonMatch[1]);
		const secs = Number(colonMatch[2]);
		if (Number.isFinite(mins) && Number.isFinite(secs)) return mins * 60 + secs;
		return null;
	}
	const secMatch = /^(?:第\s*)?(\d+(?:\.\d+)?)/.exec(token.trim());
	if (secMatch) {
		const val = Number(secMatch[1]);
		if (Number.isFinite(val)) return val;
	}
	return null;
}

function renderInline(
	text: string,
	keyPrefix: string,
	onSeekTime?: (seconds: number) => void,
	onOpenWorkspace?: () => void,
): ReactNode[] {
	const parts: ReactNode[] = [];
	let lastIndex = 0;

	for (const match of text.matchAll(INLINE_TOKEN_RE)) {
		const index = match.index ?? 0;
		if (index > lastIndex) {
			parts.push(text.slice(lastIndex, index));
		}
		const token = match[0];
		const key = `${keyPrefix}-${index}`;

		if (token.startsWith("[") && token.endsWith(")")) {
			const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
			if (linkMatch) {
				const label = linkMatch[1];
				const href = linkMatch[2];
				parts.push(
					<button
						key={key}
						type="button"
						className={styles.mdFileChip}
						title={`在工作区打开 ${href}`}
						onClick={() => onOpenWorkspace?.()}
					>
						<FileCode2 size={11} />
						<span>{label}</span>
					</button>,
				);
			} else {
				parts.push(token);
			}
		} else if (token.startsWith("**") && token.endsWith("**")) {
			const inner = token.slice(2, -2);
			const innerSec = parseTimestampSec(inner);
			if (
				innerSec !== null &&
				onSeekTime &&
				/^(?:\d{1,2}:\d{2}|(?:第\s*)?\d+.*秒)$/.test(inner.trim())
			) {
				parts.push(
					<button
						key={key}
						type="button"
						className={styles.mdTimeChip}
						title={`跳转到 ${innerSec.toFixed(1)}s`}
						onClick={() => onSeekTime(innerSec)}
					>
						{inner}
					</button>,
				);
			} else {
				parts.push(
					<strong key={key} className={styles.mdStrong}>
						{renderInline(inner, `${key}-b`, onSeekTime, onOpenWorkspace)}
					</strong>,
				);
			}
		} else if (token.startsWith("`") && token.endsWith("`")) {
			parts.push(
				<code key={key} className={styles.mdInlineCode}>
					{token.slice(1, -1)}
				</code>,
			);
		} else {
			const sec = parseTimestampSec(token);
			if (sec !== null && onSeekTime) {
				parts.push(
					<button
						key={key}
						type="button"
						className={styles.mdTimeChip}
						title={`跳转到 ${sec.toFixed(1)}s`}
						onClick={() => onSeekTime(sec)}
					>
						{token}
					</button>,
				);
			} else {
				parts.push(
					<span key={key} className={styles.mdTimeText}>
						{token}
					</span>,
				);
			}
		}
		lastIndex = index + token.length;
	}

	if (lastIndex < text.length) {
		parts.push(text.slice(lastIndex));
	}
	return parts;
}

export function VfxChatMarkdown({ content, onSeekTime, onOpenWorkspace }: VfxChatMarkdownProps) {
	const lines = content.replace(/\r\n/g, "\n").split("\n");
	const blocks: ReactNode[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i] ?? "";
		const trimmed = line.trim();

		if (!trimmed) {
			i += 1;
			continue;
		}

		// Fenced code block
		if (trimmed.startsWith("```")) {
			const codeLines: string[] = [];
			const startIdx = i;
			i += 1;
			while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
				codeLines.push(lines[i] ?? "");
				i += 1;
			}
			if (i < lines.length) i += 1;
			blocks.push(
				<pre key={`code-${startIdx}`} className={styles.mdCodeBlock}>
					<code>{codeLines.join("\n")}</code>
				</pre>,
			);
			continue;
		}

		// Horizontal rule
		if (/^[-*_]{3,}$/.test(trimmed)) {
			blocks.push(<hr key={`hr-${i}`} className={styles.mdHr} />);
			i += 1;
			continue;
		}

		// Heading (# / ## / ###)
		const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
		if (headingMatch) {
			blocks.push(
				<div key={`h-${i}`} className={styles.mdHeading}>
					{renderInline(headingMatch[2], `h-${i}`, onSeekTime, onOpenWorkspace)}
				</div>,
			);
			i += 1;
			continue;
		}

		// Unordered list
		if (/^[-*•]\s+/.test(trimmed)) {
			const items: ReactNode[] = [];
			const startIdx = i;
			while (i < lines.length && /^[-*•]\s+/.test((lines[i] ?? "").trim())) {
				const itemText = (lines[i] ?? "").trim().replace(/^[-*•]\s+/, "");
				items.push(
					<li key={`ul-${i}`}>{renderInline(itemText, `ul-${i}`, onSeekTime, onOpenWorkspace)}</li>,
				);
				i += 1;
			}
			blocks.push(
				<ul key={`ul-blk-${startIdx}`} className={styles.mdList}>
					{items}
				</ul>,
			);
			continue;
		}

		// Ordered list
		if (/^\d+\.\s+/.test(trimmed)) {
			const items: ReactNode[] = [];
			const startIdx = i;
			while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
				const itemText = (lines[i] ?? "").trim().replace(/^\d+\.\s+/, "");
				items.push(
					<li key={`ol-${i}`}>{renderInline(itemText, `ol-${i}`, onSeekTime, onOpenWorkspace)}</li>,
				);
				i += 1;
			}
			blocks.push(
				<ol key={`ol-blk-${startIdx}`} className={styles.mdListOrdered}>
					{items}
				</ol>,
			);
			continue;
		}

		// Paragraph
		const paraLines: string[] = [];
		const startIdx = i;
		while (i < lines.length) {
			const cur = (lines[i] ?? "").trim();
			if (
				!cur ||
				cur.startsWith("```") ||
				/^[-*_]{3,}$/.test(cur) ||
				/^(#{1,3})\s+/.test(cur) ||
				/^[-*•]\s+/.test(cur) ||
				/^\d+\.\s+/.test(cur)
			) {
				break;
			}
			paraLines.push(lines[i] ?? "");
			i += 1;
		}
		blocks.push(
			<p key={`p-${startIdx}`} className={styles.mdParagraph}>
				{paraLines.map((pLine, idx) => (
					<span key={`pl-${startIdx}-${idx}`}>
						{idx > 0 ? <br /> : null}
						{renderInline(pLine, `p-${startIdx}-${idx}`, onSeekTime, onOpenWorkspace)}
					</span>
				))}
			</p>,
		);
	}

	return <div className={styles.mdRoot}>{blocks}</div>;
}
