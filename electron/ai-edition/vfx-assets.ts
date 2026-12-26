import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import lucideLicense from "lucide-react/LICENSE?raw";
import { version as lucideVersion } from "lucide-react/package.json";

export const VFX_ASSET_INSTRUCTIONS = [
	"Plan assets per beat. Start with supplied footage, user assets and this project's local library. Run `node input/assets.mjs list [keyword]` for cached IDs, input/assets and past version assets. Reuse with `node input/assets.mjs reuse <id>`.",
	"To register a still image or self-contained GLB 2.0 model up to 8 MiB run `node input/assets.mjs add <slug> <relative-project-file-or-public-URL> <license-or-permission> [credit]`. Quote arguments. Only use permitted materials with known provenance. Never provide credentials, signed URLs, private footage or text to external services. Respect offline instructions. Keep required credits.",
	`Offline Lucide symbols: run \`node input/assets.mjs icon <name>\` for a specific symbol or \`node input/assets.mjs icon\` to list names. Use them for small diagram details, never as substitutes for brand marks, products or substantive demonstrations.`,
	"For original artwork, author a bespoke static SVG in work/ and run `node input/assets.mjs draw <slug> work/art.svg`. Use layered paths, gradients, material detail and local masks. Avoid scripts, CSS, embedded images, animation and external links. Use separate assets for independently moving parts. See `node input/assets.mjs help` for constraints.",
	"Use returned paths relative to output/scene.html. Keep adjacent source records and licenses. Preload assets before rendering. Use GLB only with a compatible local WebGL loader. Never depend on live URLs at playback. If an asset is unavailable, redesign the shot with available material and disclose the limitation.",
].join("\n");

// Runs outside the installed application, with only the Node standard library available.
// Each archived scene owns its assets and provenance. Only the working cache is shared.
function assetCli(icons: Record<string, string>) {
	return String.raw`import { createHash } from "node:crypto";
import { lookup } from "node:dns";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIPv4 } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const cache = "work/asset-cache";
const output = "output/assets";
const maxBytes = 8 * 1024 * 1024;
const idPattern = /^[a-z0-9_-]{1,48}-[a-f0-9]{24}$/;
const assetPattern = /\.(?:png|jpe?g|webp|svg|glb)$/i;
const icons = ${JSON.stringify(icons)};
const lucideLicense = ${JSON.stringify(lucideLicense)};
const usage = [
  "node input/assets.mjs list [keyword]  - Search this project's assets and cached source records",
  "node input/assets.mjs icon <name>     - Offline Lucide icons: " + Object.keys(icons).join(", "),
  "node input/assets.mjs reuse <id>      - Restore a cached asset and credits into output/assets",
  "node input/assets.mjs add <slug> <file-or-url> <rights> [credit]",
  "  Files: relative paths under input/assets/, work/, output/ or versions/.",
  "  URLs: public IPv4 HTTP(S) on standard ports. No credentials. Max 8 MiB per asset.",
  "  Formats: static PNG, JPEG, WebP, plain SVG or self-contained GLB 2.0 with embedded PNG/JPEG.",
  "  No external model resources or compression extensions. Use a verified license or permission.",
  "node input/assets.mjs draw <slug> [work/art.svg] - Register original vector work from file or stdin.",
  "  Slugs: 1–48 lowercase letters, digits, _ or -. SVG: max 512 KiB, UTF-8, xmlns and viewBox.",
  "  Use paths, shapes, groups, text and local gradients, masks or filters via presentation attributes.",
  "  Scripts, active CSS, events, external references, embedded images and animation are rejected.",
  "Each successful import returns a JSON path for scene.html. Never embed the SVG as raw HTML."
].join("\n");

function check(condition, message) {
  if (!condition) throw Error(message);
}

// Reject parent traversal, alternate streams, symlinks and junctions at every component.
async function directory(relative, create = false) {
  let current = root;
  for (const part of relative.split("/")) {
    check(part && !/[\\:\0]/.test(part) && !/[. ]$/.test(part) && part.toLowerCase() !== ".zaki",
      "Invalid project path");
    current = path.join(current, part);
    if (create) await fs.mkdir(current).catch(e => { if (e.code !== "EEXIST") throw e; });
    check((await fs.lstat(current)).isDirectory(), "Expected a real project directory");
  }
  return current;
}

async function read(relative, limit = maxBytes) {
  const parts = relative.split("/");
  const name = parts.pop();
  check(name && !/[\\:\0]/.test(name) && !/[. ]$/.test(name), "Invalid project filename");
  const file = path.join(await directory(parts.join("/")), name);
  const stat = await fs.lstat(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size <= limit, "Unsafe or oversized project file");
  return fs.readFile(file);
}

async function writeOnce(folder, name, data) {
  const file = path.join(await directory(folder, true), name);
  try {
    await fs.writeFile(file, data, { flag: "wx" });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    check((await read(folder + "/" + name)).equals(data), "A conflicting asset already exists");
  }
}

async function bytes(stream, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    size += chunk.length;
    check(size <= limit, "Asset exceeds size limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Keep the transport IPv4-only. Validate the address actually used by the socket,
// including numeric literals and every redirect. No agent pool, cookies or auth.
const blocked = new BlockList();
for (const cidr of [
  "0.0.0.0/8","10.0.0.0/8","100.64.0.0/10","127.0.0.0/8","169.254.0.0/16",
  "172.16.0.0/12","192.0.0.0/24","192.0.2.0/24","192.88.99.0/24","192.168.0.0/16",
  "198.18.0.0/15","198.51.100.0/24","203.0.113.0/24","224.0.0.0/4","240.0.0.0/4",
  "168.63.129.16/32"
]) {
  const [address, bits] = cidr.split("/");
  blocked.addSubnet(address, Number(bits));
}
const allowed = ip => isIPv4(ip) && !blocked.check(ip);

async function download(url, signal = AbortSignal.timeout(15000), hops = 0) {
  const secure = url.protocol === "https:";
  check((secure || url.protocol === "http:") && !url.username && !url.password && !url.port &&
    !url.hostname.includes(":") && !/(^|\.)localhost\.?$/i.test(url.hostname) &&
    ![...url.searchParams.keys()].some(k => /token|signature|secret|key|auth|credential/i.test(k)) &&
    (!isIPv4(url.hostname) || allowed(url.hostname)), "Only public asset URLs are supported");
  const response = await new Promise((resolve, reject) => {
    (secure ? https : http).get(url, {
      agent: false, family: 4, signal, headers: { Accept: "image/svg+xml,image/png,image/jpeg,image/webp,model/gltf-binary,application/octet-stream" },
      lookup(host, options, callback) {
        lookup(host, { family: 4 }, (error, ip) => {
          if (error || !allowed(ip)) return callback(Error("Non-public or unavailable asset host"));
          callback(null, ip, 4);
        });
      }
    }, resolve).on("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    const redirect = response.headers.location;
    check(hops < 3 && redirect && [301,302,303,307,308].includes(response.statusCode),
      "Asset download failed (HTTP " + response.statusCode + ")");
    const next = new URL(redirect, url);
    check(!secure || next.protocol === "https:", "Insecure redirect");
    return download(next, signal, hops + 1);
  }
  return bytes(response, maxBytes);
}

// Parse a small, static SVG grammar. Reject unrecognised markup instead of guessing
// whether arbitrary XML, CSS or event handlers are safe to import.
const tags = new Set(("svg g defs path rect circle ellipse polygon polyline line title desc text tspan " +
  "linearGradient radialGradient stop clipPath mask filter feGaussianBlur feDropShadow feOffset " +
  "feFlood feMerge feMergeNode feBlend feComposite").split(" "));
const attrs = new Set(("viewBox width height x y dx dy x1 x2 y1 y2 cx cy rx ry r fx fy d points " +
  "id fill stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset " +
  "stroke-miterlimit opacity fill-opacity stroke-opacity fill-rule clip-rule clip-path mask filter " +
  "transform offset stop-color stop-opacity gradientUnits gradientTransform spreadMethod " +
  "clipPathUnits maskUnits filterUnits stdDeviation in in2 result flood-color flood-opacity mode " +
  "operator color font-family font-size font-weight text-anchor letter-spacing preserveAspectRatio " +
  "vector-effect role aria-label aria-hidden focusable").split(" "));

function checkSvg(data) {
  check(data.length <= 524288, "SVG exceeds 512 KiB");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(data).trim()
    .replace(/^<\?xml\s+version=["']1\.0["'](?:\s+encoding=["']utf-8["'])?\s*\?>/i, "").trim();
  const stack = [];
  let count = 0, index = 0, xmlns = false;
  const token = /<(\/?)([A-Za-z]+)([^<>]*?)(\/?)>/gy;
  const attribute = /\s+([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy;
  while (index < source.length) {
    const next = source.indexOf("<", index);
    check(next >= 0 && !/[>\0]|&(?!(?:amp|lt|gt|quot|apos);)/.test(source.slice(index, next)),
      "Invalid static SVG");
    token.lastIndex = next;
    const match = token.exec(source);
    check(match && tags.has(match[2]), "Unsupported SVG tag");
    const [, closing, tag, properties, single] = match;
    index = token.lastIndex;
    if (closing) {
      check(!single && !properties.trim() && stack.pop() === tag, "Mismatched SVG closing tag");
      continue;
    }
    check((count === 0 ? next === 0 && tag === "svg" : stack.length && tag !== "svg") &&
      ++count < 10000 && stack.length < 32, "Invalid SVG structure");
    const seen = new Set();
    let offset = 0;
    const last = properties.trimEnd().length;
    while (offset < last) {
      attribute.lastIndex = offset;
      const entry = attribute.exec(properties);
      check(entry && !seen.has(entry[1]), "Invalid SVG attribute");
      const key = entry[1], value = entry[2] ?? entry[3];
      seen.add(key);
      offset = attribute.lastIndex;
      if (key === "xmlns" && tag === "svg" && value === "http://www.w3.org/2000/svg") {
        xmlns = true;
        continue;
      }
      // Icon libraries may carry inert layout hints on the outer SVG.
      if (key === "style" && tag === "svg" && value.split(";").every(part =>
        !part.trim() || /^(?:flex|line-height|display|vertical-align)\s*:\s*[-a-zA-Z0-9.% ]+$/.test(part.trim())
      )) continue;
      const plain = value.replace(/url\(#[\w.-]+\)/g, "");
      check(attrs.has(key) && !/[\\&:;{}@!/*\0]/.test(plain) &&
        !/(?:url|image|image-set|src|var|attr|expression)\s*\(/i.test(plain),
        "Unsupported SVG attribute or reference: " + key);
    }
    if (!single) stack.push(tag);
  }
  check(xmlns && !stack.length, "SVG must use the standard xmlns and be well formed");
}

function raster(ext, w, h) {
  check(w && h && w <= 16384 && h <= 16384 && w * h <= 40_000_000, "Unsupported image dimensions");
  return ext;
}

// Accept only the two-chunk, embedded-buffer subset of glTF 2.0. Never resolve
// a URI or dispatch an extension that could fetch a resource or load a decoder.
function glb(data) {
  check(data.length >= 32 && data.readUInt32LE(4) === 2 && data.readUInt32LE(8) === data.length,
    "Invalid GLB header");
  const jsonSize = data.readUInt32LE(12), bin = 20 + jsonSize;
  check(jsonSize <= 1048576 && jsonSize % 4 === 0 && bin + 8 <= data.length &&
    data.readUInt32LE(16) === 0x4e4f534a && data.readUInt32LE(bin + 4) === 0x004e4942 &&
    data.readUInt32LE(bin) === data.length - bin - 8 && data.length % 4 === 0, "Invalid GLB chunks");
  const json = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(20, bin));
  const model = JSON.parse(json, (key, value) => {
    check(!/^(uri|url|href|__proto__|constructor|prototype)$/i.test(key), "Non-local GLB reference");
    if (key === "extensions" || key === "extensionsUsed" || key === "extensionsRequired") {
      const names = key === "extensions" ? Object.keys(value) : value;
      check(Array.isArray(names) && names.every(name => /^KHR_(materials_\w+|texture_transform)$/.test(name)),
        "Unsupported GLB extension");
    }
    return value;
  });
  const length = model.buffers?.[0]?.byteLength, views = model.bufferViews;
  const padding = data.length - bin - 8 - length;
  check(model.asset?.version === "2.0" && Array.isArray(model.buffers) && model.buffers.length === 1 &&
    Number.isInteger(length) && length > 0 && padding >= 0 && padding <= 3 &&
    Array.isArray(views) && views.length && views.length <= 4096, "Invalid GLB buffer");
  for (const view of views) {
    const start = view.byteOffset ?? 0;
    check(view.buffer === 0 && Number.isInteger(start) && start >= 0 &&
      Number.isInteger(view.byteLength) && view.byteLength > 0 && start + view.byteLength <= length,
      "Invalid GLB buffer view");
  }
  for (const accessor of model.accessors || []) {
    const view = views[accessor.bufferView], offset = accessor.byteOffset ?? 0;
    const bytes = {5120:1,5121:1,5122:2,5123:2,5125:4,5126:4}[accessor.componentType];
    const size = bytes * {SCALAR:1,VEC2:2,VEC3:3,VEC4:4,MAT2:4,MAT3:9,MAT4:16}[accessor.type];
    const stride = view?.byteStride ?? size;
    check(Number.isInteger(accessor.bufferView) && view && !accessor.sparse &&
      Number.isInteger(offset) && offset >= 0 && Number.isInteger(accessor.count) && accessor.count > 0 &&
      Number.isInteger(stride) && stride >= size && stride <= 252 &&
      offset + (accessor.count - 1) * stride + size <= view.byteLength, "Unsupported GLB accessor");
  }
  const images = model.images ?? [];
  check(Array.isArray(images) && images.length <= 32, "Too many GLB images");
  for (const image of images) {
    const view = views[image.bufferView];
    check(Number.isInteger(image.bufferView) && view, "Invalid GLB image");
    const start = bin + 8 + (view.byteOffset ?? 0);
    const mime = { png: "image/png", jpg: "image/jpeg" }[rasterFormat(data.subarray(start, start + view.byteLength))];
    check(mime && mime === image.mimeType, "Unsupported GLB image");
  }
  return "glb";
}

function rasterFormat(data) {
  if (data.length >= 33 && data.toString("hex", 0, 8) === "89504e470d0a1a0a" &&
    data.toString("latin1", 12, 16) === "IHDR" && !data.includes("acTL")) {
    return raster("png", data.readUInt32BE(16), data.readUInt32BE(20));
  }
  if (data.length > 4 && data.toString("hex", 0, 3) === "ffd8ff" &&
    data.readUInt16BE(data.length - 2) === 0xffd9) {
    for (let pos = 2; pos + 9 <= data.length && data[pos] === 255;) {
      const marker = data[pos + 1];
      if (marker === 255) { pos++; continue; }
      if (marker >= 0xc0 && marker <= 0xc3) {
        return raster("jpg", data.readUInt16BE(pos + 7), data.readUInt16BE(pos + 5));
      }
      pos += 2 + data.readUInt16BE(pos + 2);
    }
    throw Error("Unsupported JPEG header");
  }
  if (data.length >= 25 && data.toString("latin1", 0, 4) === "RIFF" &&
    data.toString("latin1", 8, 15) === "WEBPVP8" && !data.includes("ANIM")) {
    switch (String.fromCharCode(data[15])) {
      case " ": return raster("webp", data.readUInt16LE(26) & 16383, data.readUInt16LE(28) & 16383);
      case "L": {
        const bits = data.readUInt32LE(21);
        return raster("webp", (bits & 16383) + 1, ((bits >>> 14) & 16383) + 1);
      }
      case "X": return raster("webp", data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1);
    }
  }
}

function format(data) {
  if (data.toString("latin1", 0, 4) === "glTF") return glb(data);
  const kind = rasterFormat(data);
  if (kind) return kind;
  checkSvg(data);
  return "svg";
}

const digest = data => createHash("sha256").update(data).digest("hex");
const makeId = record => record.name + "-" + digest(JSON.stringify(record)).slice(0, 24);

async function publish(record, data, reuse) {
  const ext = record.format;
  if (reuse) check(format(data) === ext && digest(data) === record.sha256, "Corrupt asset");
  const id = makeId(record);
  check(idPattern.test(id), "Invalid asset ID");
  const file = id + "." + ext;
  const meta = Buffer.from(JSON.stringify(record, null, 2) + "\n");
  for (const dir of reuse ? [output] : [cache, output]) {
    await writeOnce(dir, file, data);
    await writeOnce(dir, id + ".json", meta);
  }
  return { id, path: "assets/" + file, ...record, licenseText: undefined };
}

async function cached(id) {
  check(idPattern.test(id), "Invalid asset ID");
  const record = JSON.parse((await read(cache + "/" + id + ".json", 32768)).toString());
  check(makeId(record) === id && ["png","jpg","webp","svg","glb"].includes(record.format), "Corrupt index");
  return record;
}

async function list(keyword) {
  const items = [];
  const matches = value => value.toLowerCase().includes(keyword.toLowerCase());
  let remaining = 12000;
  async function scan(folder, depth) {
    let entries;
    try { entries = await fs.readdir(await directory(folder), { withFileTypes: true }); }
    catch { return; }
    if (folder === "versions") entries.sort((a,b) => b.name.localeCompare(a.name, "en", { numeric: true }));
    for (const entry of entries) {
      if (items.length >= 80 || --remaining <= 0) return;
      const file = folder + "/" + entry.name;
      if (entry.isDirectory() && depth && entry.name.toLowerCase() !== ".zaki") await scan(file, depth - 1);
      if (!entry.isFile()) continue;
      if (folder === cache && entry.name.endsWith(".json")) {
        const id = entry.name.slice(0, -5);
        const record = await cached(id).catch(() => null);
        if (record && matches(JSON.stringify(record))) items.push({ id, ...record, licenseText: undefined });
      } else if (folder !== cache && assetPattern.test(file) && matches(file)) {
        items.push({ file });
      }
    }
  }
  for (const [folder, depth] of [[cache,0], ["input/assets",2], ["output",2], ["versions",3]]) {
    await scan(folder, depth);
  }
  return items;
}

async function run([command, name, source, rights, credit = ""]) {
  if (!command || command === "help" || command === "--help") return usage;
  if (command === "list") return list(name || "");
  if (command === "icon") {
    if (!name) return Object.keys(icons);
    check(Object.hasOwn(icons, name), "Available Lucide icons: " + Object.keys(icons).join(", "));
    const data = Buffer.from(icons[name]);
    return publish({ name, source: "https://lucide.dev/icons/" + name,
      rights: "ISC and MIT (Feather portions)", credit: "Lucide contributors and Cole Bemis",
      packageVersion: ${JSON.stringify(lucideVersion)}, licenseText: lucideLicense,
      format: format(data), sha256: digest(data) }, data, false);
  }
  if (command === "reuse") {
    const record = await cached(name);
    return publish(record, await read(cache + "/" + name + "." + record.format), true);
  }
  check(["add","draw"].includes(command) && /^[a-z0-9_-]{1,48}$/.test(name || ""), usage);
  const original = command === "draw";
  let data;
  if (original) {
    check(!source || /^work\/.+\.svg$/i.test(source), "Expected a work/*.svg file");
    data = source ? await read(source, 524288) : await bytes(process.stdin, 524288);
    source = source || "original-svg";
    rights = "original artwork (creator declaration)";
  } else {
    check(source && source.length <= 2048 && rights?.trim() && rights.length <= 512 &&
      credit.length <= 512 && !/^(unknown|none|n\/a|unverified)$/i.test(rights.trim()), usage);
    if (/^https?:\/\//i.test(source)) data = await download(new URL(source));
    else {
      check(/^(input\/assets|work|output|versions)\//.test(source) && assetPattern.test(source),
        "Expected a relative project asset path");
      data = await read(source);
    }
  }
  const ext = format(data);
  check(!original || ext === "svg", "Expected original SVG artwork");
  return publish({ name, source, rights, credit, format: ext, sha256: digest(data) }, data, false);
}

try {
  const result = await run(process.argv.slice(2));
  console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
`;
}

export async function prepareVfxAssets(workspaceDir: string): Promise<void> {
	const input = path.join(workspaceDir, "input");
	await fs.mkdir(input, { recursive: true });
	if (!(await fs.lstat(input)).isDirectory()) throw new Error("Invalid VFX input directory");
	const helper = path.join(input, "assets.mjs");
	const temporary = path.join(input, `.assets-${randomUUID()}.tmp`);
	// Keep React server rendering out of the main startup path.
	const { iconSvgs } = await import("./vfx-icons");
	await fs.writeFile(temporary, assetCli(iconSvgs), { flag: "wx" });
	try {
		await fs.rename(temporary, helper);
	} finally {
		await fs.rm(temporary, { force: true });
	}
}
