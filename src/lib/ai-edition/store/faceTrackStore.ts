// Zustand store + IndexedDB cache for offline face-tracking trajectories.
// Mirrors the matte cache UX: run once per sourcePath, then play/scrub at 60fps with zero inference.

import { create } from "zustand";
import { FACE_TRACK_VERSION, type FaceTrackData } from "../portrait/faceTrack";
import { extractFaceTrackFromVideo } from "../portrait/faceTrackExtractor";

const DB_NAME = "zakistudio_face_tracks_v1";
const STORE_NAME = "tracks";

function openDb(): Promise<IDBDatabase | null> {
	if (typeof indexedDB === "undefined") return Promise.resolve(null);
	return new Promise((resolve) => {
		try {
			const req = indexedDB.open(DB_NAME, 1);
			req.onupgradeneeded = () => {
				const db = req.result;
				if (!db.objectStoreNames.contains(STORE_NAME)) {
					db.createObjectStore(STORE_NAME);
				}
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => resolve(null);
		} catch {
			resolve(null);
		}
	});
}

async function readCachedTrack(sourcePath: string): Promise<FaceTrackData | null> {
	const db = await openDb();
	if (!db) return null;
	return new Promise((resolve) => {
		try {
			const tx = db.transaction(STORE_NAME, "readonly");
			const req = tx.objectStore(STORE_NAME).get(sourcePath);
			req.onsuccess = () => {
				const value = req.result as FaceTrackData | undefined;
				if (value && value.version === FACE_TRACK_VERSION && Array.isArray(value.frames)) {
					resolve(value);
				} else {
					resolve(null);
				}
			};
			req.onerror = () => resolve(null);
		} catch {
			resolve(null);
		}
	});
}

async function writeCachedTrack(sourcePath: string, track: FaceTrackData): Promise<void> {
	const db = await openDb();
	if (!db) return;
	return new Promise((resolve) => {
		try {
			const tx = db.transaction(STORE_NAME, "readwrite");
			tx.objectStore(STORE_NAME).put(track, sourcePath);
			tx.oncomplete = () => resolve();
			tx.onerror = () => resolve();
		} catch {
			resolve();
		}
	});
}

export type FaceTrackStatus = "idle" | "running" | "ready" | "error";

export interface FaceTrackEntry {
	status: FaceTrackStatus;
	progress: number;
	track: FaceTrackData | null;
	error?: string;
}

interface FaceTrackStoreState {
	entries: Record<string, FaceTrackEntry>;
	loadCached: (sourcePath: string) => Promise<FaceTrackData | null>;
	generate: (sourcePath: string, force?: boolean) => Promise<FaceTrackData | null>;
	cancel: (sourcePath: string) => void;
	reset: () => void;
}

const activeControllers = new Map<string, AbortController>();

export const useFaceTrackStore = create<FaceTrackStoreState>((set, get) => ({
	entries: {},

	async loadCached(sourcePath) {
		const existing = get().entries[sourcePath];
		if (existing?.track) return existing.track;
		if (existing?.status === "running") return null;

		const cached = await readCachedTrack(sourcePath);
		if (cached) {
			set((state) => ({
				entries: {
					...state.entries,
					[sourcePath]: { status: "ready", progress: 100, track: cached },
				},
			}));
			return cached;
		}
		return null;
	},

	async generate(sourcePath, force = false) {
		if (!force) {
			const cached = await get().loadCached(sourcePath);
			if (cached) return cached;
		}

		// Abort any previous in-flight run for this source.
		activeControllers.get(sourcePath)?.abort();
		const controller = new AbortController();
		activeControllers.set(sourcePath, controller);

		set((state) => ({
			entries: {
				...state.entries,
				[sourcePath]: {
					status: "running",
					progress: 0,
					track: state.entries[sourcePath]?.track ?? null,
				},
			},
		}));

		try {
			const track = await extractFaceTrackFromVideo(sourcePath, {
				signal: controller.signal,
				onProgress: (progress) => {
					if (activeControllers.get(sourcePath) !== controller) return;
					set((state) => ({
						entries: {
							...state.entries,
							[sourcePath]: {
								...(state.entries[sourcePath] ?? { track: null }),
								status: "running",
								progress,
							},
						},
					}));
				},
			});

			if (activeControllers.get(sourcePath) !== controller) return null;
			activeControllers.delete(sourcePath);
			await writeCachedTrack(sourcePath, track);

			set((state) => ({
				entries: {
					...state.entries,
					[sourcePath]: { status: "ready", progress: 100, track },
				},
			}));
			return track;
		} catch (error) {
			if (activeControllers.get(sourcePath) === controller) {
				activeControllers.delete(sourcePath);
			}
			const isAbort = error instanceof DOMException && error.name === "AbortError";
			set((state) => {
				const prev = state.entries[sourcePath];
				if (isAbort) {
					return {
						entries: {
							...state.entries,
							[sourcePath]: prev?.track
								? { status: "ready", progress: 100, track: prev.track }
								: { status: "idle", progress: 0, track: null },
						},
					};
				}
				return {
					entries: {
						...state.entries,
						[sourcePath]: {
							status: "error",
							progress: 0,
							track: prev?.track ?? null,
							error: error instanceof Error ? error.message : String(error),
						},
					},
				};
			});
			return null;
		}
	},

	cancel(sourcePath) {
		const controller = activeControllers.get(sourcePath);
		if (controller) {
			controller.abort();
			activeControllers.delete(sourcePath);
		}
	},

	reset() {
		for (const controller of activeControllers.values()) controller.abort();
		activeControllers.clear();
		set({ entries: {} });
	},
}));
