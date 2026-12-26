// Coarse composited-frame signals are review hints, never an artistic pass/fail score.
export interface FrameProbe {
	timeSec: number;
	luma: number[];
}

export function frameLuma(bgra: Uint8Array): number[] {
	const luma: number[] = [];
	for (let i = 0; i + 3 < bgra.length; i += 4) {
		luma.push(Math.round((bgra[i] + 2 * bgra[i + 1] + bgra[i + 2]) / 4));
	}
	return luma;
}

export function frameWarnings(frames: FrameProbe[]): string[] {
	const flat: number[] = [];
	const still: string[] = [];
	const matches: string[] = [];
	for (let i = 0; i < frames.length; i++) {
		const { luma, timeSec } = frames[i];
		if (!luma.length) continue;
		if (Math.max(...luma) - Math.min(...luma) < 5) flat.push(timeSec);
		for (let j = i - 1; j >= 0; j--) {
			const prev = frames[j];
			if (prev.luma.length !== luma.length || timeSec <= prev.timeSec) continue;
			const diff = luma.reduce((sum, x, k) => sum + Math.abs(x - prev.luma[k]), 0) / luma.length;
			const pair = prev.timeSec + "–" + timeSec + "s";
			if (j === i - 1 && diff < 0.75) still.push(pair);
			if (timeSec - prev.timeSec > 2 && diff < 6) {
				matches.push(pair);
				break;
			}
		}
	}
	return [
		flat.length ? "画面近乎纯色，核对留白或黑场：" + flat.join("s、") + "s" : "",
		still.length ? "相邻样本变化很小，核对动作与停顿：" + still.slice(0, 6).join("、") : "",
		matches.length
			? "远隔样本外观接近，核对有意呼应或重复套版：" + matches.slice(0, 6).join("、")
			: "",
	].filter(Boolean);
}
