import { createHash } from "node:crypto";
import type { MatteEngineId } from "../../src/lib/ai-edition/portrait/config";
import type { MediaFingerprint } from "../media/mediaLinksRegistry";
import { MATTE_DEFAULT_LONG_EDGE_PX, MATTE_FORMAT_VERSION } from "./spec";

/**
 * Cache key for a generated matte.
 *
 * A matte is a pure function of (camera file content, engine, engine version,
// resolution, output format). The key is the hash of exactly those, so:
 *
 *   * re-opening a project reuses the matte instead of recomputing it;
 *   * re-recording the camera changes the content fingerprint, so the key changes
 *     and the stale matte is never served;
 *   * shipping a new model or a new pixel contract changes `engineVersion` /
 *     `MATTE_FORMAT_VERSION`, invalidating every matte in the field at once
 *     rather than compositing a file that no longer means what the shader assumes.
 *
 * The key deliberately does NOT include the source PATH or its mtime. `mattePath`
 * is persisted as an absolute path in the document and projects get moved, copied
 * and re-imported; keying on path/mtime would throw away a perfectly valid matte on
 * every move. Keying on CONTENT is what `mediaLinksRegistry` already does for the
 * camera link itself, and the trade-off it accepts there (two different files with
 * identical size + 64KB head + 64KB tail would collide) is the same one accepted
 * here — see that module's header for why sampling beats hashing gigabytes.
 */

export interface MatteCacheKeyInput {
	/** Content fingerprint of the camera file (size + head/tail sample). */
	fingerprint: MediaFingerprint;
	engine: MatteEngineId;
	/**
	 * Identifies the exact model / request configuration that will run.
	 *
	 * Must change whenever the produced alpha would change: the model file revision,
	 * the quality level, the temporal-state handling. It is a free-form string so an
	 * engine can encode whatever it needs (`"rvm-mobilenetv3-fp32@sha256:…"`,
	 * `"vision-person-segmentation/accurate/1"`).
	 */
	engineVersion: string;
	/** Target long edge in pixels. Part of the key: a re-render at another size is a different file. */
	longEdgePx?: number;
	/** Output contract version. Defaults to the current `MATTE_FORMAT_VERSION`. */
	formatVersion?: number;
}

/**
 * Version of the key's own canonical serialisation. Bump when the FIELDS below
 * change, so old keys cannot collide with new ones by accident.
 */
const CACHE_KEY_SCHEMA_VERSION = 1;

/** sha256 hex — 64 lowercase hex characters. */
export type MatteCacheKey = string;

const CACHE_KEY_RE = /^[0-9a-f]{64}$/;

/**
 * Builds the cache key.
 *
 * The canonical string is assembled field by field rather than via `JSON.stringify`
 * on an object: key order in a serialised object is a property of the engine that
 * produced it, and a key that silently changes because a field was reordered would
 * invalidate every cache in the field for no reason. Fields are joined with a
 * separator that cannot appear in any of them (base64 alphabet excludes "\n"), so
 * no combination of values can be re-partitioned into a different input.
 */
export function buildMatteCacheKey(input: MatteCacheKeyInput): MatteCacheKey {
	const canonical = [
		`keySchema=${CACHE_KEY_SCHEMA_VERSION}`,
		`format=${input.formatVersion ?? MATTE_FORMAT_VERSION}`,
		`engine=${input.engine}`,
		`engineVersion=${input.engineVersion}`,
		`longEdge=${input.longEdgePx ?? MATTE_DEFAULT_LONG_EDGE_PX}`,
		`sizeBytes=${input.fingerprint.sizeBytes}`,
		`head=${input.fingerprint.headSampleBase64}`,
		`tail=${input.fingerprint.tailSampleBase64}`,
	].join("\n");
	return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * True for a value this module could have produced.
 *
 * `matteKey` is read back out of a document, which is untrusted input — a
 * hand-edited or foreign file can put anything there. Everything that turns a key
 * into a filesystem path goes through this first, so a key can never escape the
 * cache directory (`../../…`) or smuggle a separator into a filename.
 */
export function isMatteCacheKey(value: unknown): value is MatteCacheKey {
	return typeof value === "string" && CACHE_KEY_RE.test(value);
}
