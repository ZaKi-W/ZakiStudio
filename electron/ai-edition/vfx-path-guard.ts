import fs from "node:fs/promises";
import path from "node:path";

export interface SafeWorkspacePathOptions {
	mustExist: boolean;
	/** Reject target files that are hardlinked (nlink > 1) when reading existing inputs. */
	rejectHardlinks?: boolean;
}

/**
 * Resolves a relative path safely inside `workspaceDir` and within one of
 * `allowedPrefixes`, walking every path component from the workspace root so
 * intermediate symlinks, parent directory escapes, and symlinked targets are
 * reliably blocked — even for not-yet-created output files.
 */
export async function assertSafeWorkspacePath(
	workspaceDir: string,
	relativePath: string,
	allowedPrefixes: readonly string[],
	options: SafeWorkspacePathOptions,
): Promise<string> {
	if (
		typeof relativePath !== "string" ||
		!relativePath ||
		path.isAbsolute(relativePath) ||
		/[\0\\]/.test(relativePath)
	) {
		throw new Error(`Unsafe workspace path: ${String(relativePath)}`);
	}
	const normalized = relativePath.replace(/^\.\//, "");
	const parts = normalized.split("/");
	if (parts.some((p) => !p || p === "." || p === ".." || p === ".zaki" || /[. ]$/.test(p))) {
		throw new Error(`Path traversal or reserved segment rejected: ${relativePath}`);
	}
	const matchedPrefix = allowedPrefixes.find((prefix) => normalized.startsWith(prefix));
	if (!matchedPrefix) {
		throw new Error(`Path "${relativePath}" must be inside one of: ${allowedPrefixes.join(", ")}`);
	}

	const workspaceReal = await fs.realpath(path.resolve(workspaceDir));
	const resolved = path.resolve(workspaceReal, normalized);
	if (!resolved.startsWith(workspaceReal + path.sep)) {
		throw new Error(`Path escapes workspace root: ${relativePath}`);
	}

	// Walk every segment from workspaceReal downward.
	// - Every existing segment must NOT be a symlink.
	// - The deepest existing ancestor's realpath must stay inside workspaceReal
	//   and (once past the prefix root) inside the allowed prefix's real directory.
	let current = workspaceReal;
	let deepestExisting = workspaceReal;
	let prefixReal: string | null = null;
	const prefixParts = matchedPrefix.replace(/\/$/, "").split("/").filter(Boolean);

	for (let i = 0; i < parts.length; i++) {
		current = path.join(current, parts[i]);
		let stat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
		try {
			stat = await fs.lstat(current);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				if (options.mustExist) {
					throw new Error(`Required workspace file does not exist: ${relativePath}`);
				}
				break;
			}
			throw err;
		}
		if (stat.isSymbolicLink()) {
			throw new Error(`Symlink rejected in workspace path: ${relativePath}`);
		}
		const isLast = i === parts.length - 1;
		if (!isLast && !stat.isDirectory()) {
			throw new Error(`Expected directory component in workspace path: ${relativePath}`);
		}
		if (isLast && !stat.isFile()) {
			throw new Error(`Target workspace path must be a regular file: ${relativePath}`);
		}
		if (isLast && options.rejectHardlinks && stat.nlink > 1) {
			throw new Error(`Hardlinked file rejected: ${relativePath}`);
		}
		deepestExisting = current;
		if (i === prefixParts.length - 1) {
			prefixReal = await fs.realpath(current);
		}
	}

	const ancestorReal = await fs.realpath(deepestExisting);
	if (ancestorReal !== workspaceReal && !ancestorReal.startsWith(workspaceReal + path.sep)) {
		throw new Error(`Realpath ancestor escapes workspace: ${relativePath}`);
	}
	if (
		prefixReal &&
		ancestorReal !== prefixReal &&
		!ancestorReal.startsWith(prefixReal + path.sep)
	) {
		throw new Error(`Realpath ancestor escapes allowed directory: ${relativePath}`);
	}
	return resolved;
}

/**
 * Generates an inline JS implementation of `assertSafeWorkspacePath` with
 * identical semantics so sandbox CLI helpers (`input/metal-stage.mjs`) never
 * drift from the main-process validator.
 */
export function serializeSafeWorkspacePathHelper(): string {
	return `async function assertSafeWorkspacePath(workspaceDir, relativePath, allowedPrefixes, options) {
  if (typeof relativePath !== "string" || !relativePath || path.isAbsolute(relativePath) || /[\\0\\\\]/.test(relativePath)) {
    throw new Error("Unsafe workspace path: " + String(relativePath));
  }
  const normalized = relativePath.replace(/^\\.\\//, "");
  const parts = normalized.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p === ".zaki" || /[. ]$/.test(p))) {
    throw new Error("Path traversal or reserved segment rejected: " + relativePath);
  }
  const matchedPrefix = allowedPrefixes.find((prefix) => normalized.startsWith(prefix));
  if (!matchedPrefix) {
    throw new Error('Path "' + relativePath + '" must be inside one of: ' + allowedPrefixes.join(", "));
  }
  const workspaceReal = await fs.realpath(path.resolve(workspaceDir));
  const resolved = path.resolve(workspaceReal, normalized);
  if (!resolved.startsWith(workspaceReal + path.sep)) {
    throw new Error("Path escapes workspace root: " + relativePath);
  }
  let current = workspaceReal;
  let deepestExisting = workspaceReal;
  let prefixReal = null;
  const prefixParts = matchedPrefix.replace(/\\/$/, "").split("/").filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    let stat = null;
    try {
      stat = await fs.lstat(current);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        if (options && options.mustExist) {
          throw new Error("Required workspace file does not exist: " + relativePath);
        }
        break;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error("Symlink rejected in workspace path: " + relativePath);
    }
    const isLast = i === parts.length - 1;
    if (!isLast && !stat.isDirectory()) {
      throw new Error("Expected directory component in workspace path: " + relativePath);
    }
    if (isLast && !stat.isFile()) {
      throw new Error("Target workspace path must be a regular file: " + relativePath);
    }
    if (isLast && options && options.rejectHardlinks && stat.nlink > 1) {
      throw new Error("Hardlinked file rejected: " + relativePath);
    }
    deepestExisting = current;
    if (i === prefixParts.length - 1) {
      prefixReal = await fs.realpath(current);
    }
  }
  const ancestorReal = await fs.realpath(deepestExisting);
  if (ancestorReal !== workspaceReal && !ancestorReal.startsWith(workspaceReal + path.sep)) {
    throw new Error("Realpath ancestor escapes workspace: " + relativePath);
  }
  if (prefixReal && ancestorReal !== prefixReal && !ancestorReal.startsWith(prefixReal + path.sep)) {
    throw new Error("Realpath ancestor escapes allowed directory: " + relativePath);
  }
  return resolved;
}`;
}
