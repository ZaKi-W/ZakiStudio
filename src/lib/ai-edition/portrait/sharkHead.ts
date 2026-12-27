import * as THREE from "three";
import { type HeadMaskRig, type HeadPose, makeRig, mat, oval } from "./headRigUtils";

const { lerp, smoothstep, clamp } = THREE.MathUtils;
const bell = (v: number) => Math.exp(-v * v);
const WIDTH = 0.468;
const LIP_RADIUS = 0.441;
const SPAN = 0.373;
const CORNER = Math.asin(SPAN / LIP_RADIUS);
const LIP_DEPTH = 0.614;

// The jaw and tooth roots use the same deformed lip line.
function lipAnchor(u: number) {
	const x = SPAN * u;
	const y = -0.327 + 0.126 * u * u + 0.012 * u;
	const z = LIP_DEPTH * Math.sqrt(1 - (x / LIP_RADIUS) ** 2);
	return { u, x, y, z, arch: Math.max(0, 1 - u * u) ** 0.67 };
}
type LipAnchor = ReturnType<typeof lipAnchor>;

function lips({ u, x, y, z, arch }: LipAnchor, pose: HeadPose) {
	const { jaw, smile, pucker, mouthX } = pose;
	const corner = u < 0 ? pose.smileL : pose.smileR;
	const frown = u < 0 ? pose.frownL : pose.frownR;
	const dx = mouthX * 0.033 + x * (0.081 * smile - (0.55 - 0.12 * jaw) * pucker);
	const dy =
		(corner * 0.072 - frown * 0.132 * (1 - pucker) - 0.106 * pucker - 0.075 * jaw) * u * u +
		0.073 * jaw +
		0.024 * smile;
	const dz = 0.044 * pucker * arch - 1.62 * x * dx;
	const gap = (0.01 + 0.338 * jaw + (0.134 * smile + 0.115 * pucker) * (1 - 0.8 * jaw)) * arch;
	const retreat = gap * (0.38 + 0.11 * jaw);
	return { x: x + dx, y: y + dy, z: z + dz, dx, dy, dz, gap, retreat };
}

// Each longitude runs from the crown over the snout, through the mouth, then under the jaw.
function meridian(angle: number) {
	const s = Math.sin(angle);
	const c = Math.cos(angle);
	const f = Math.max(0, c);
	const front = smoothstep(c, 0.05, Math.cos(CORNER));
	const u = clamp((LIP_RADIUS * s) / SPAN, -1, 1);
	const anchor = lipAnchor(u);
	const lip = new THREE.Vector3(s * LIP_RADIUS, lerp(-0.123, anchor.y, front), c * LIP_DEPTH);
	const wedge = f * (1.2 - Math.sqrt(0.04 + s * s));
	const ridge = 0.218 + 0.077 * f - 0.254 * wedge;
	const side = bell((Math.abs(angle) - 1.03) / 0.24);
	const upper = new THREE.CatmullRomCurve3([
		new THREE.Vector3(0, 0.483, -0.125),
		new THREE.Vector3(0.228 * s, 0.446 - 0.046 * wedge, 0.39 * c - 0.086),
		new THREE.Vector3(0.361 * s, 0.366 - 0.134 * wedge, 0.584 * c + 0.043 * wedge - 0.041),
		new THREE.Vector3(0.43 * s, ridge + 0.064, 0.663 * c + 0.128 * wedge),
		new THREE.Vector3(0.458 * s, ridge, 0.69 * c + 0.137 * wedge),
		new THREE.Vector3(0.453 * s, ridge - 0.052, 0.68 * c + 0.126 * wedge - 0.023 * side),
		new THREE.Vector3(WIDTH * s, 0.061 - 0.178 * wedge, 0.663 * c + 0.068 * wedge - 0.014 * side),
		new THREE.Vector3(0.463 * s, lerp(lip.y, 0.015 - 0.169 * wedge, 0.52), 0.67 * c),
		new THREE.Vector3(0.451 * s, lip.y + 0.024, 0.642 * c),
		lip,
	]);
	const lower = new THREE.CatmullRomCurve3([
		lip,
		new THREE.Vector3(0.444 * s, lip.y - 0.025, 0.626 * c),
		new THREE.Vector3(0.419 * s, lerp(lip.y, -0.47, 0.39), 0.588 * c + 0.009),
		new THREE.Vector3(0.339 * s, lerp(lip.y, -0.473, 0.72), 0.471 * c + 0.026),
		new THREE.Vector3(0.19 * s, -0.441 - 0.034 * c, 0.289 * c + 0.116),
		new THREE.Vector3(0, -0.491, 0.245),
	]);
	return { anchor, upper, lower, front };
}

function addHead(root: THREE.Group) {
	const columns = 160;
	const top = 54;
	const cavity = 16;
	const bottom = 30;
	const geometry = new THREE.PlaneGeometry(1, 1, columns, top + cavity + bottom);
	const position = geometry.attributes.position;
	if (position instanceof THREE.BufferAttribute) position.setUsage(THREE.DynamicDrawUsage);
	const colors = new THREE.BufferAttribute(new Float32Array(position.count * 3), 3);
	const slate = new THREE.Color(0x596674);
	const blue = new THREE.Color(0x8cabb9);
	const pearl = new THREE.Color(0xd9edf0);
	const throat = new THREE.Color(0x2b1520);
	const gum = new THREE.Color(0xbc6f73);
	const shade = new THREE.Color();
	type Point = {
		i: number;
		x: number;
		y: number;
		z: number;
		lip: number;
		weight: number;
		chin: number;
		brow: number;
	};
	const slices: { anchor: LipAnchor; points: Point[] }[] = [];
	const vertex = new THREE.Vector3();
	for (let j = 0; j <= columns; j++) {
		const angle = 2 * Math.PI * (j / columns - 0.5);
		const { anchor, upper, lower, front } = meridian(angle);
		const browWidth = bell((Math.abs(angle) - 0.874) / 0.328);
		const points: Point[] = [];
		const back = 1 - smoothstep(Math.cos(angle), -0.25, 0.64);
		const temple = bell((Math.abs(angle) - 1.027) / 0.185);
		for (let k = 0; k <= top + cavity + bottom; k++) {
			const i = k * (columns + 1) + j;
			const lip = clamp((k - top) / cavity, 0, 1);
			const t = Math.max(0, (k - top - cavity) / bottom);
			const h = Math.min(1, k / top);
			if (k <= top) upper.getPoint(h, vertex);
			else lower.getPoint(t, vertex);
			const inside = Math.sin(Math.PI * lip) * anchor.arch * front;
			// Round off the flanks and nape behind the corners of the mouth.
			const phi = 1.803 * h + (Math.PI - 1.803) * t;
			const ring = Math.sin(phi);
			vertex.x = lerp(vertex.x, WIDTH * Math.sin(angle) * ring, back);
			vertex.y = lerp(vertex.y, 0.483 * Math.cos(phi) - 0.008 * t, back);
			vertex.z = lerp(
				vertex.z,
				0.699 * Math.cos(angle) * ring + (1 - ring) * lerp(-0.125, 0.245, t),
				back,
			);
			const socket = temple * bell((h - 0.612) / 0.088);
			vertex.x -= 0.008 * socket * Math.sign(angle);
			// Flatten the tangent at the pole, so the chin stays rounded when it drops.
			vertex.y = lerp(vertex.y, -0.491, smoothstep(t, 0.79, 1));
			const { x, y } = vertex;
			const z = vertex.z - 0.242 * inside;
			const crease = bell((k <= top ? 1 - h : t) * 18) * front;
			shade.lerpColors(slate, blue, smoothstep(h, 0.39, 0.73));
			shade.lerp(pearl, smoothstep(h + t, 0.63, 1.14));
			const finRoot = bell(x / 0.115) * bell((z + 0.118) / 0.213) * smoothstep(y, 0.3, 0.46);
			shade.multiplyScalar(1 - 0.23 * crease - 0.29 * socket - 0.26 * finRoot);
			if (lip > 0 && lip < 1 && front > 0) {
				shade.lerp(gum, smoothstep(inside, 0, 0.06));
				shade.lerp(throat, smoothstep(inside, 0.04, 0.48));
			}
			colors.setXYZ(i, shade.r, shade.g, shade.b);
			position.setXYZ(i, x, y, z);
			const weight = smoothstep(h, 0.68, 1) * front;
			const chin = smoothstep(t, 0.13, 1) * (1 - 0.83 * back * (1 - smoothstep(t, 0.24, 1)));
			const brow = browWidth * bell((h - 0.449) / 0.141);
			if (weight || chin || brow > 0.001) points.push({ i, x, y, z, lip, weight, chin, brow });
		}
		slices.push({ anchor, points });
	}
	geometry.setAttribute("color", colors);
	geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 0.95);
	const skin = mat(0xffffff, 0.41);
	skin.vertexColors = true;
	const head = new THREE.Mesh(geometry, skin);
	head.name = "shark-head";
	root.add(head);
	// Interpolate the skin at a longitude and a row, including animated positions.
	const a = new THREE.Vector3();
	const b = new THREE.Vector3();
	const sample = (angle: number, h: number, out: THREE.Vector3) => {
		const col = (angle / (2 * Math.PI) + 0.5) * columns;
		const row = top * h;
		const i = Math.floor(row) * (columns + 1) + Math.floor(col);
		const j = i + columns + 1;
		const f = col % 1;
		out.fromBufferAttribute(position, i).lerp(a.fromBufferAttribute(position, i + 1), f);
		b.fromBufferAttribute(position, j).lerp(a.fromBufferAttribute(position, j + 1), f);
		return out.lerp(b, row % 1);
	};
	const update = (pose: HeadPose) => {
		const drop = 0.202 * pose.jaw + (0.054 * pose.smile + 0.067 * pose.pucker) * (1 - pose.jaw);
		for (const { anchor, points } of slices) {
			const { dx, dy, dz, gap, retreat } = lips(anchor, pose);
			const lift = anchor.u < 0 ? pose.browL : pose.browR;
			const browShift = 0.043 * lift + 0.027 * pose.browUp;
			for (const { i, x, y, z, lip, weight, chin, brow } of points) {
				const influence = weight * (1 - chin);
				position.setXYZ(
					i,
					x + influence * dx,
					y + influence * (dy - gap * lip) - chin * drop + brow * browShift,
					z + influence * (dz - retreat * lip) - chin * drop * 0.28,
				);
			}
		}
		position.needsUpdate = true;
		geometry.computeVertexNormals();
	};
	return { sample, update };
}

// A row of separate, softly tipped crowns in one draw call. The roots stay
// behind the gum and only the exposed part moves into view as the lips part.
function addTeeth(root: THREE.Group, upper: boolean) {
	const count = upper ? 11 : 10;
	const segments = 16;
	const rings = [
		[0, 0.76],
		[0.09, 0.98],
		[0.26, 1],
		[0.56, 0.74],
		[0.84, 0.385],
		[0.958, 0.21],
		[1, 0.018],
	] as const;
	const geometry = new THREE.BufferGeometry();
	const position = new THREE.BufferAttribute(
		new Float32Array(count * rings.length * segments * 3),
		3,
	);
	const colors = new THREE.BufferAttribute(new Float32Array(position.count * 3), 3);
	const indices: number[] = [];
	const samples: { i: number; anchor: LipAnchor; h: number; thickness: number }[] = [];
	for (let n = 0; n < count; n++) {
		const center = (n - (count - 1) / 2) * 0.168;
		for (const [row, [h, radius]] of rings.entries()) {
			for (let j = 0; j < segments; j++) {
				const theta = (Math.PI * 2 * j) / segments;
				const i = (n * rings.length + row) * segments + j;
				const u = center + Math.cos(theta) * radius * 0.077;
				const thickness = Math.sin(theta) * radius * 0.015;
				const tone = 0.57 + 0.43 * smoothstep(h, 0, 0.52);
				colors.setXYZ(i, tone, tone * 0.95, tone * 0.84);
				samples.push({ i, anchor: lipAnchor(u), h, thickness });
				if (!row) continue;
				const next = j === segments - 1 ? i - segments + 1 : i + 1;
				const a = i - segments,
					b = next - segments;
				if (upper) indices.push(a, b, i, b, next, i);
				else indices.push(a, i, b, b, i, next);
			}
		}
	}
	geometry.setIndex(indices);
	geometry.setAttribute("position", position);
	geometry.setAttribute("color", colors);
	geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, -0.22, 0.45), 0.55);
	const enamel = mat(0xffffff, 0.38);
	enamel.vertexColors = true;
	const row = new THREE.Mesh(geometry, enamel);
	row.name = upper ? "upper-teeth" : "lower-teeth";
	root.add(row);
	return (pose: HeadPose) => {
		const open = pose.jaw + 0.34 * pose.smile;
		const reveal =
			smoothstep(open, upper ? 0.032 : 0.15, upper ? 0.39 : 0.55) *
			(1 - smoothstep(pose.pucker, 0.19, 0.8));
		row.visible = reveal > 0.02;
		for (const { i, anchor, h, thickness } of samples) {
			const lip = lips(anchor, pose);
			const length = Math.min(
				(upper ? 0.059 : 0.064) * (1 - 0.35 * anchor.u * anchor.u),
				lip.gap * 0.44,
			);
			const d = (h - 0.21) * length * reveal;
			position.setXYZ(
				i,
				lip.x,
				lip.y + (upper ? d * -1 : d - lip.gap),
				lip.z - (upper ? 0 : lip.retreat) - 0.02 - 0.008 * h + thickness,
			);
		}
		position.needsUpdate = true;
		if (row.visible) geometry.computeVertexNormals();
	};
}

type SampleSkin = ReturnType<typeof addHead>["sample"];

function addEye(root: THREE.Group, side: number, sample: SampleSkin) {
	const segments = 24;
	const geometry = new THREE.PlaneGeometry(2, 2, segments, segments);
	const glint = (segments / 3) * (segments + 1) + segments / 2 - 1 - side * 4;
	const position = geometry.attributes.position;
	const disk = position.clone();
	const colors = new THREE.BufferAttribute(new Float32Array(position.count * 3), 3);
	const tint = new THREE.Color();
	const iris = new THREE.Color(0x1d3846);
	for (let i = 0; i < disk.count; i++) {
		// Map the square to a disk, keeping the lid corners fixed through a blink.
		const x = disk.getX(i),
			y = disk.getY(i);
		const dome = (1 - x * x) * (1 - y * y);
		disk.setXYZ(i, x * Math.sqrt(1 - (y * y) / 2), y * Math.sqrt(1 - (x * x) / 2), dome);
		tint.set(0x07101d).lerp(iris, smoothstep(-y, 0.3, 0.95) * smoothstep(dome, 0, 0.22));
		colors.setXYZ(i, tint.r, tint.g, tint.b);
	}
	geometry.setAttribute("color", colors);
	geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(side * 0.39, 0.09, 0.33), 0.27);
	const glass = mat(0xffffff, 0.32);
	glass.vertexColors = true;
	const eye = new THREE.Mesh(geometry, glass);
	eye.name = side < 0 ? "eye-left" : "eye-right";
	const shine = oval(0.011, 0.014, 0.011, new THREE.MeshBasicMaterial({ color: 0xf8ffff }));
	eye.add(shine);
	root.add(eye);
	const point = new THREE.Vector3();
	return (pose: HeadPose) => {
		const blink = side < 0 ? pose.blinkL : pose.blinkR;
		const lift = side < 0 ? pose.browL : pose.browR;
		const squint = side < 0 ? pose.squintL : pose.squintR;
		const wide = side < 0 ? pose.wideL : pose.wideR;
		const angle = side * 1.024 + pose.lookX * 0.069;
		const row = 0.613 - 0.021 * lift - 0.027 * pose.lookY - 0.012 * pose.browUp;
		const height = (1 - 0.881 * blink) * (1 + 0.21 * wide - 0.48 * squint - 0.15 * pose.smile);
		const bend = 0.028 * blink + 0.011 * squint;
		const tilt = side * (0.017 * lift - 0.009 * pose.browUp - 0.004);
		for (let i = 0; i < position.count; i++) {
			const x = disk.getX(i),
				y = disk.getY(i);
			const h = row - height * 0.068 * y + bend * (x * x - 0.38) - tilt * x;
			sample(angle + 0.129 * x, h, point);
			const offset = 0.0018 + Math.sqrt(disk.getZ(i)) * height * 0.026;
			position.setXYZ(i, point.x + side * offset, point.y, point.z + offset * 0.55);
		}
		position.needsUpdate = true;
		geometry.computeVertexNormals();
		shine.position.fromBufferAttribute(position, glint);
		shine.scale.setScalar(height);
		shine.visible = blink < 0.84;
	};
}

// Attach the curved gill marks to both cheeks, even in an asymmetric smile.
function addGills(root: THREE.Group, sample: SampleSkin) {
	const points: { angle: number; row: number; side: number }[] = [];
	const indices: number[] = [];
	for (const side of [-1, 1]) {
		for (let j = 0; j < 3; j++) {
			for (let i = 0; i <= 16; i++) {
				const t = i / 8 - 1;
				const arc = 1.368 + 0.061 * j - 0.039 * t * t - 0.015 * t;
				const width = 0.012 * Math.sqrt(1 - t * t);
				const row = 0.793 - (0.092 - 0.012 * j) * t;
				const n = points.length;
				points.push(
					{ angle: side * arc - width, row, side },
					{ angle: side * arc + width, row, side },
				);
				if (i > 0) indices.push(n - 2, n - 1, n, n - 1, n + 1, n);
			}
		}
	}
	const geometry = new THREE.BufferGeometry();
	const position = new THREE.BufferAttribute(new Float32Array(points.length * 3), 3);
	geometry.setIndex(indices);
	geometry.setAttribute("position", position);
	geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 0.6);
	root.add(new THREE.Mesh(geometry, mat(0x5c7a88, 0.78)));
	const vertex = new THREE.Vector3();
	return () => {
		for (let i = 0; i < points.length; i++) {
			const { angle, row, side } = points[i];
			sample(angle, row, vertex);
			position.setXYZ(i, vertex.x + side * 0.0015, vertex.y, vertex.z);
		}
		position.needsUpdate = true;
		geometry.computeVertexNormals();
	};
}

function makeFin(dorsal: boolean) {
	const geometry = new THREE.SphereGeometry(1, 36, 32);
	const p = geometry.attributes.position;
	const colors = new THREE.BufferAttribute(new Float32Array(p.count * 3), 3);
	const tint = new THREE.Color();
	const slate = new THREE.Color(0x546674);
	const mist = new THREE.Color(0x839aa6);
	for (let i = 0; i < p.count; i++) {
		const t = (p.getY(i) + 1) / 2;
		const taper = 1 - 0.765 * t;
		p.setXYZ(
			i,
			(dorsal ? 0.118 : 0.068) * taper * p.getX(i) +
				(dorsal ? 0.036 * t * t - 0.013 : 0.083 * t * t),
			(dorsal ? 0.494 : 0.372) * t,
			(dorsal ? 0.368 : 0.284) * taper * p.getZ(i) - (dorsal ? 0.241 : 0.273) * t * t,
		);
		tint.lerpColors(slate, mist, smoothstep(t, 0.1, 1));
		colors.setXYZ(i, tint.r, tint.g, tint.b);
	}
	geometry.setAttribute("color", colors);
	geometry.computeVertexNormals();
	const skin = mat(0xffffff, 0.45);
	skin.vertexColors = true;
	return new THREE.Mesh(geometry, skin);
}

function addTail(root: THREE.Group) {
	const skin = mat(0xffffff, 0.47);
	skin.vertexColors = true;
	const spine = new THREE.CatmullRomCurve3([
		new THREE.Vector3(0, -0.012, -0.19),
		new THREE.Vector3(-0.027, -0.118, -0.405),
		new THREE.Vector3(0.021, -0.215, -0.538),
		new THREE.Vector3(0.097, -0.313, -0.603),
		new THREE.Vector3(0.221, -0.391, -0.606),
		new THREE.Vector3(0.362, -0.418, -0.55),
	]);
	const dorsal = new THREE.Color(0x607688);
	const ventral = new THREE.Color(0xb9d6e1);
	const color = new THREE.Color();
	const pivot = new THREE.Group();
	root.add(pivot);
	for (const fin of [false, true]) {
		const geometry = new THREE.SphereGeometry(1, 32, 56);
		const p = geometry.attributes.position;
		const colors = new THREE.BufferAttribute(new Float32Array(p.count * 3), 3);
		for (let i = 0; i < p.count; i++) {
			const x = p.getX(i),
				y = p.getY(i),
				z = p.getZ(i);
			const t = (y + 1) * 0.5;
			if (fin) {
				const sweep = 0.174 * y * y + 0.025 * y;
				const chord = 0.071 - 0.014 * bell(y / 0.118) - 0.034 * y * y;
				const along = sweep + x * chord;
				p.setXYZ(
					i,
					0.325 + along * 0.79 - 0.021 * z + 0.092 * y,
					-0.417 + 0.239 * y - 0.309 * along,
					-0.578 + along * 0.579 + 0.034 * z,
				);
				color.lerpColors(dorsal, ventral, 0.12 + 0.25 * (1 - x));
			} else {
				const v = spine.getPoint(t);
				const tangent = spine.getTangent(t);
				const r = 0.298 * (1 - t) ** 2 + 0.076;
				p.setXYZ(i, v.x - tangent.z * x * r, v.y + z * r * 1.23, v.z + tangent.x * x * r);
				color.lerpColors(dorsal, ventral, smoothstep(-z, -0.38, 0.72));
			}
			colors.setXYZ(i, color.r, color.g, color.b);
		}
		geometry.setAttribute("color", colors);
		geometry.computeVertexNormals();
		pivot.add(new THREE.Mesh(geometry, skin));
	}
	return pivot;
}

export function buildSharkRig(): HeadMaskRig {
	const root = new THREE.Group();
	const head = addHead(root);
	const gills = addGills(root, head.sample);
	const center = lipAnchor(0);
	const tail = addTail(root);
	const upper = addTeeth(root, true);
	const lower = addTeeth(root, false);
	const tongue = new THREE.Mesh(new THREE.SphereGeometry(1, 40, 24), mat(0xffffff, 0.5));
	tongue.material.vertexColors = true;
	tongue.name = "tongue";
	const surface = tongue.geometry.attributes.position;
	const pink = new THREE.Color(0xfa989d);
	const base = new THREE.Color(0xab4559);
	const tint = new THREE.Color();
	const colors = new THREE.BufferAttribute(new Float32Array(surface.count * 3), 3);
	for (let i = 0; i < surface.count; i++) {
		const x = surface.getX(i),
			y = surface.getY(i),
			z = surface.getZ(i);
		const groove = bell(x / 0.14) * smoothstep(y, 0, 0.83);
		surface.setXYZ(
			i,
			0.196 * x * (1 - 0.18 * z),
			0.081 * y - 0.009 * groove - 0.029 * z,
			0.119 * z,
		);
		tint.lerpColors(base, pink, smoothstep(z + y, -0.46, 1.15) - 0.16 * groove);
		colors.setXYZ(i, tint.r, tint.g, tint.b);
	}
	tongue.geometry.setAttribute("color", colors);
	tongue.geometry.computeVertexNormals();
	const dorsal = makeFin(true);
	dorsal.position.set(0, 0.355, -0.097);
	root.add(dorsal, tongue);
	const nose = mat(0x485d6a, 0.88);
	const sides = [-1, 1].map((side) => {
		const eye = addEye(root, side, head.sample);
		const flipper = makeFin(false);
		flipper.position.set(side * 0.354, -0.055, -0.129);
		flipper.scale.x = side;
		const slit = oval(0.017, 0.006, 0.008, nose);
		slit.name = "nostril";
		slit.rotation.set(0.48, side * 0.65, side * 0.32);
		root.add(flipper, slit);
		return { side, eye, flipper, slit };
	});
	return makeRig(root, (pose) => {
		head.update(pose);
		gills();
		upper(pose);
		lower(pose);
		const lip = lips(center, pose);
		const show = smoothstep(lip.gap, 0.048, 0.181);
		tongue.visible = show > 0;
		tongue.scale.set(
			(1 + 0.1 * pose.smile - 0.52 * pose.pucker) * show,
			show * (0.22 + 0.82 * pose.jaw),
			show * (0.58 + 0.42 * pose.jaw),
		);
		tongue.position.set(lip.x, lip.y - (0.91 - 0.22 * show) * lip.gap, lip.z - lip.retreat - 0.16);
		tail.rotation.y = -0.025 * pose.smile - 0.114 * pose.jaw + 0.047 * pose.lookX;
		dorsal.rotation.z = 0.075 * (pose.browR - pose.browL);
		for (const { side, eye, flipper, slit } of sides) {
			eye(pose);
			head.sample(side * 0.27, 0.56, slit.position);
			const lift = side < 0 ? pose.browL : pose.browR;
			flipper.rotation.z = -side * (1.637 - 0.143 * pose.jaw - 0.171 * pose.smile - 0.16 * lift);
		}
	});
}
