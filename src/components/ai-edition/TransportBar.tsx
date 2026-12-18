import { Pause, Play, SkipBack, SkipForward } from "lucide-react";
import { memo, useEffect, useRef } from "react";
import { useScopedT } from "@/contexts/I18nContext";
import type { AxcutClip } from "@/lib/ai-edition/schema";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import { formatSec } from "@/lib/ai-edition/timeline/format";
import styles from "./NewEditorShell.module.css";

interface TransportBarProps {
	playing: boolean;
	/** Live scrub position while a timeline drag is in flight; null = follow the store. */
	overrideTimeSec: number | null;
	clips: AxcutClip[];
	onTogglePlay: () => void;
	onPrevClip: () => void;
	onNextClip: () => void;
	onSeek?: (sec: number) => void;
}

export const TransportBar = memo(function TransportBar({
	playing,
	overrideTimeSec,
	clips,
	onTogglePlay,
	onPrevClip,
	onNextClip,
}: TransportBarProps) {
	const te = useScopedT("editor");
	const storeTimeSec = useProjectStore.getState().currentTimeSec;
	const currentTimeSec = overrideTimeSec ?? storeTimeSec;
	const virtualDurationSec = clips.reduce(
		(acc, c) => acc + (c.timelineEndSec - c.timelineStartSec),
		0,
	);
	const inputMax = virtualDurationSec || 1;
	const clampedTime = Math.min(Math.max(currentTimeSec, 0), inputMax);
	const timeElRef = useRef<HTMLSpanElement | null>(null);

	useEffect(() => {
		const paint = (timeSec: number) => {
			if (overrideTimeSec !== null) return;
			const value = Math.min(Math.max(timeSec, 0), inputMax);
			if (timeElRef.current) timeElRef.current.textContent = formatSec(value);
		};
		paint(useProjectStore.getState().currentTimeSec);
		return useProjectStore.subscribe((state, previousState) => {
			if (state.currentTimeSec !== previousState.currentTimeSec) paint(state.currentTimeSec);
		});
	}, [inputMax, overrideTimeSec]);

	return (
		<div className={styles.transport} role="toolbar" aria-label={te("transport.playbackControls")}>
			<button
				type="button"
				className={`${styles.tbtn} ${styles.play}`}
				title={te("transport.playPauseTitle")}
				aria-label={te("transport.playPause")}
				data-playing={playing}
				onClick={onTogglePlay}
			>
				{playing ? <Pause size={13} fill="currentColor" /> : <Play size={13} fill="currentColor" />}
			</button>
			<button
				type="button"
				className={styles.tbtn}
				title={te("transport.previousClip")}
				aria-label={te("transport.previousClip")}
				onClick={onPrevClip}
			>
				<SkipBack size={13} />
			</button>
			<button
				type="button"
				className={styles.tbtn}
				title={te("transport.nextClip")}
				aria-label={te("transport.nextClip")}
				onClick={onNextClip}
			>
				<SkipForward size={13} />
			</button>
			<span className={styles.time}>
				<span ref={timeElRef}>{formatSec(clampedTime)}</span>
				<span className={styles.sep}>/</span>
				<span className={styles.total}>{formatSec(virtualDurationSec)}</span>
			</span>
		</div>
	);
});
