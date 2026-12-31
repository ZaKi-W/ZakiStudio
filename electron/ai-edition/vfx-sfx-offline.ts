import fs from "node:fs/promises";
import { z } from "zod";

const eventSchema = z.object({
	timeSec: z.number().finite().nonnegative(),
	kind: z.enum(["keyClick", "guideSnap", "glassNote", "chordResolve", "whoosh", "pop"]),
	pan: z.number().min(-1).max(1),
	pitchHz: z.number().min(30).max(6000),
	volume: z.number().min(0).max(1),
});
export type SwarmEvent = z.infer<typeof eventSchema>;

// Also embedded in the page via Function.toString(). Keep all dependencies local.
export function synthesizeSwarmEvent(event: SwarmEvent): Float32Array {
	const click = event.kind === "keyClick";
	const snap = event.kind === "guideSnap";
	const chord = event.kind === "chordResolve";
	const whoosh = event.kind === "whoosh";
	const pop = event.kind === "pop";
	const durSec = click ? 0.046 : snap ? 0.052 : chord ? 0.68 : whoosh ? 0.28 : pop ? 0.1 : 0.38;
	const samples = new Float32Array(Math.round(48000 * durSec));
	let noise = Math.floor(event.timeSec * 48000) + 1;
	for (let i = 0; i < samples.length; i++) {
		const t = i / 48000;
		const phase = t * event.pitchHz * 2 * Math.PI;
		let value: number;
		if (click) {
			noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
			value =
				(noise / 2147483648 - 1) * 0.35 * Math.exp(-t * 540) +
				0.6 * Math.sin(phase) * Math.exp(-t * 130);
		} else if (snap) {
			value = 0.48 * Math.sin(phase) * Math.exp(-t * 115);
		} else if (whoosh) {
			noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
			const env = Math.sin((t / durSec) * Math.PI);
			value = (noise / 2147483648 - 1) * 0.55 * env;
		} else if (pop) {
			const sweep = event.pitchHz * (1 - 0.65 * (t / durSec));
			value = 0.65 * Math.sin(t * sweep * 2 * Math.PI) * Math.exp(-t * 32);
		} else {
			const tone = chord
				? (Math.sin(phase) +
						Math.sin(phase * 1.259921) +
						Math.sin(phase * 1.498307) +
						Math.sin(phase * 1.887749) +
						Math.sin(phase * 2.244924)) *
					0.16
				: Math.sin(phase) * 0.65 + Math.sin(phase * 3) * 0.07;
			value = tone * Math.exp(-t * (chord ? 9 : 16));
		}
		samples[i] =
			value * event.volume * Math.min(1, i / (click ? 6 : 72), (samples.length - i) / 120);
	}
	return samples;
}
const rate = 48000;
export function parseSwarmEvents(input: unknown, duration: number) {
	if (!Array.isArray(input)) return [];
	const events: SwarmEvent[] = [];
	let last = -1;
	for (const entry of input.slice(0, 100000)) {
		const result = eventSchema.safeParse(entry);
		if (!result.success) continue;
		const event = result.data;
		if (!event.volume || event.timeSec >= duration || event.timeSec - last < 0.015) continue;
		events.push(event);
		last = event.timeSec;
	}
	return events;
}

// A one-second tail accommodates the longest sound across a block boundary.
export async function writeSwarmWav(
	file: string,
	events: SwarmEvent[],
	duration: number,
	signal?: AbortSignal,
) {
	const frames = Math.ceil(duration * rate);
	if (!Number.isSafeInteger(frames) || frames <= 0 || frames * 4 + 36 > 0xffffffff)
		throw new Error("Invalid CursorSwarm audio length");
	const header = Buffer.alloc(44);
	header.write("RIFF");
	header.writeUInt32LE(36 + frames * 4, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(2, 22);
	header.writeUInt32LE(rate, 24);
	header.writeUInt32LE(rate * 4, 28);
	header.writeUInt16LE(4, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(frames * 4, 40);
	const out = await fs.open(file, "wx");
	let failed = false;
	try {
		await out.writeFile(header);
		const mix = new Float32Array(rate * 4);
		const limit = 10 ** (-14 / 20);
		let index = 0;
		for (let base = 0; base < frames; base += rate) {
			signal?.throwIfAborted();
			const count = Math.min(rate, frames - base);
			while (index < events.length && Math.round(events[index].timeSec * rate) < base + count) {
				const event = events[index++];
				const start = Math.round(event.timeSec * rate) - base;
				const samples = synthesizeSwarmEvent(event);
				const theta = ((event.pan + 1) * Math.PI) / 4;
				const left = Math.cos(theta);
				const right = Math.sin(theta);
				for (let i = 0; i < samples.length; i++) {
					mix[(start + i) * 2] += samples[i] * left;
					mix[(start + i) * 2 + 1] += samples[i] * right;
				}
			}
			const block = Buffer.allocUnsafe(count * 4);
			for (let i = 0; i < count * 2; i++)
				block.writeInt16LE(Math.round(32767 * limit * Math.tanh(mix[i] / limit)), i * 2);
			await out.writeFile(block);
			mix.copyWithin(0, rate * 2);
			mix.fill(0, rate * 2);
		}
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		await out.close();
		if (failed) await fs.rm(file, { force: true }).catch(() => undefined);
	}
}
