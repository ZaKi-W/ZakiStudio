import fs from "node:fs/promises";
import path from "node:path";

/** Only the native Save As dialog may authorize replacing an existing subtitle. */
export async function writeSubtitles(
	target: string,
	data: Buffer,
	choosePath: () => Promise<string | undefined>,
): Promise<string | undefined> {
	try {
		await fs.writeFile(target, data, { flag: "wx" });
		return target;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}

	const selected = await choosePath();
	if (!selected) return undefined;
	if (!path.isAbsolute(selected) || path.extname(selected).toLowerCase() !== ".srt") {
		throw new Error("Invalid subtitle path");
	}
	await fs.writeFile(selected, data);
	return selected;
}
