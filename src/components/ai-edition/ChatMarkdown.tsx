// Lightweight, XSS-safe Markdown renderer for AI assistant messages.
// Renders paragraphs, headings, lists, fenced code blocks, inline bold/code,
// and subtle mono highlights for timeline timestamps (e.g. 0:12.5).

import type { ReactNode } from "react";
import styles from "./NewEditorShell.module.css";

interface ChatMarkdownProps {
	content: string;
}

const INLINE_TOKEN_RE = /(\*\*[^*]+\*\*|`[^`]+`|\b\d{1,2}:\d{2}(?:\.\d+)?\b)/g;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
	const parts: ReactNode[] = [];
	let lastIndex = 0;

	for (const match of text.matchAll(INLINE_TOKEN_RE)) {
		const index = match.index ?? 0;
		if (index > lastIndex) {
			parts.push(text.slice(lastIndex, index));
		}
		const token = match[0];
		const key = `${keyPrefix}-${index}`;
		if (token.startsWith("**") && token.endsWith("**")) {
			parts.push(<strong key={key}>{token.slice(2, -2)}</strong>);
		} else if (token.startsWith("`") && token.endsWith("`")) {
			parts.push(
				<code key={key} className={styles.mdInlineCode}>
					{token.slice(1, -1)}
				</code>,
			);
		} else {
			parts.push(
				<span key={key} className={styles.mdTimestamp}>
					{token}
				</span>,
			);
		}
		lastIndex = index + token.length;
	}

	if (lastIndex < text.length) {
		parts.push(text.slice(lastIndex));
	}
	return parts;
}

export function ChatMarkdown({ content }: ChatMarkdownProps) {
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

		// Heading (# / ## / ###)
		const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
		if (headingMatch) {
			blocks.push(
				<div key={`h-${i}`} className={styles.mdHeading}>
					{renderInline(headingMatch[2], `h-${i}`)}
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
				items.push(<li key={`ul-${i}`}>{renderInline(itemText, `ul-${i}`)}</li>);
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
				items.push(<li key={`ol-${i}`}>{renderInline(itemText, `ol-${i}`)}</li>);
				i += 1;
			}
			blocks.push(
				<ol key={`ol-blk-${startIdx}`} className={styles.mdListOrdered}>
					{items}
				</ol>,
			);
			continue;
		}

		// Paragraph: group consecutive plain lines
		const paraLines: string[] = [];
		const startIdx = i;
		while (i < lines.length) {
			const cur = (lines[i] ?? "").trim();
			if (
				!cur ||
				cur.startsWith("```") ||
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
						{renderInline(pLine, `p-${startIdx}-${idx}`)}
					</span>
				))}
			</p>,
		);
	}

	return <div className={styles.mdRoot}>{blocks}</div>;
}
