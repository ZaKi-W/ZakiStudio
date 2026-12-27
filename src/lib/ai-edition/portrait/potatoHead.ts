import * as THREE from "three";
import { box, type HeadMaskRig, makeRig, mat, oval } from "./headRigUtils";

const HEIGHT = 0.6;

// Use the same gently asymmetric cross sections for the skin and its features.
function center(t: number) {
	return 0.026 * Math.sin(4 * t) + 0.009 * Math.cos(9 * t);
}

function width(t: number) {
	return 0.56 * (1 - 0.12 * t + 0.016 * Math.cos(8 * t));
}

function depth(t: number) {
	return 0.5 * (1 - 0.07 * t + 0.02 * Math.sin(7 * t));
}

function faceZ(x: number, y: number) {
	const t = y / HEIGHT;
	const u = (x - center(t)) / width(t);
	return depth(t) * Math.sqrt(Math.max(0, 1 - t * t - u * u));
}

function skin() {
	const geometry = new THREE.SphereGeometry(1, 80, 56);
	const vertices = geometry.attributes.position;
	const colors = new THREE.BufferAttribute(new Float32Array(vertices.count * 3), 3);
	const caramel = new THREE.Color(0xce783f);
	const butter = new THREE.Color(0xffcf83);
	const rose = new THREE.Color(0xfa795e);
	const shade = new THREE.Color();
	for (let i = 0; i < vertices.count; i++) {
		const t = vertices.getY(i);
		const x = center(t) + vertices.getX(i) * width(t);
		const y = t * HEIGHT;
		const z = vertices.getZ(i) * depth(t);
		vertices.setXYZ(i, x, y, z);
		shade.lerpColors(caramel, butter, 0.52 + 0.28 * t + 0.32 * z);
		if (z > 0) {
			const cheek = ((Math.abs(x) - 0.31) / 0.116) ** 2 + ((y + 0.065) / 0.076) ** 2;
			shade.lerp(rose, 0.94 * Math.exp(-cheek));
		}
		colors.setXYZ(i, shade.r, shade.g, shade.b);
	}
	geometry.setAttribute("color", colors);
	geometry.computeVertexNormals();
	const material = mat(0xffffff, 0.79);
	material.vertexColors = true;
	return new THREE.Mesh(geometry, material);
}

function makeSprout() {
	const sprout = new THREE.Group();
	sprout.position.set(center(1), 0.55, 0);
	const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.023, 0.17, 12), mat(0x609340));
	stem.position.y = 0.08;
	sprout.add(stem);

	// A tapered tip, raised midrib and curled blade keep the leaves legible in profile.
	for (const side of [-1, 1]) {
		const geometry = new THREE.SphereGeometry(1, 24, 16);
		const p = geometry.attributes.position;
		for (let i = 0; i < p.count; i++) {
			const t = (p.getY(i) + 1) / 2;
			const span = p.getX(i) * (1.14 - 0.58 * t);
			p.setXYZ(
				i,
				span * 0.087,
				t * 0.222,
				p.getZ(i) * 0.023 + 0.04 * Math.sin(Math.PI * t) - 0.026 * Math.abs(span),
			);
		}
		geometry.computeVertexNormals();
		const leaf = new THREE.Mesh(geometry, mat(side < 0 ? 0x79bb50 : 0xb1d94c, 0.54));
		leaf.position.y = 0.146;
		leaf.rotation.order = "ZXY";
		leaf.rotation.z = -side * (side < 0 ? 1.24 : 0.97);
		leaf.rotation.x = -0.28;
		if (side < 0) leaf.scale.setScalar(0.82);
		sprout.add(leaf);
	}
	return sprout;
}

function makeEye(root: THREE.Group, x: number, y: number, size: number) {
	const eye = new THREE.Group();
	eye.position.set(x, y, faceZ(x, y) - 0.012);
	eye.rotation.y = x * 1.18;
	eye.rotation.x = -y;
	const white = oval(0.119, 0.132, 0.068, mat(0xfff9e8, 0.43));
	const pupil = oval(0.073, 0.088, 0.035, mat(0x321d1c, 0.22));
	const glint = oval(0.017, 0.019, 0.008, new THREE.MeshBasicMaterial({ color: 0xffffff }));
	// Keep the highlight fixed to the pupil as the gaze changes.
	glint.position.set(-0.022, 0.032, 0.032);
	pupil.add(glint);
	eye.add(white, pupil);
	root.add(eye);

	const brow = oval(0.078, 0.021, 0.024, mat(0x643827));
	root.add(brow);
	return (blink: number, lookX: number, lookY: number, lift: number) => {
		eye.scale.set(size, size * (1 - 0.92 * blink), size);
		pupil.position.set(lookX * 0.033 - x * 0.03, lookY * 0.031, 0.058);
		const browY = y + size * 0.172 + lift;
		brow.position.set(x, browY, faceZ(x, browY));
		brow.rotation.set(-browY * 1.6, x * 1.7, -x * (0.7 + 8 * lift));
	};
}

export function buildPotatoHeadRig(): HeadMaskRig {
	const root = new THREE.Group();
	const sprout = makeSprout();
	root.add(skin(), sprout);

	const freckle = mat(0xb56332, 0.84);
	for (const [x, y, radius] of [
		[-0.37, -0.043, 0.016],
		[-0.309, -0.024, 0.012],
		[-0.326, -0.086, 0.019],
		[0.28, -0.062, 0.016],
		[0.342, -0.035, 0.018],
		[0.365, -0.083, 0.012],
		[-0.246, 0.39, 0.027],
		[-0.162, 0.438, 0.016],
		[0.401, 0.22, 0.02],
	]) {
		const spot = new THREE.Mesh(new THREE.SphereGeometry(radius, 12, 8), freckle);
		spot.position.set(x, y, faceZ(x, y) - radius * 0.46);
		root.add(spot);
	}

	const left = makeEye(root, -0.18, 0.104, 1);
	const right = makeEye(root, 0.185, 0.126, 0.88);
	const nose = oval(0.075, 0.052, 0.057, mat(0xe9894b, 0.56));
	nose.position.set(0, -0.037, faceZ(0, -0.037));
	root.add(nose);

	// Warp the smile onto the skin so its corners stay attached as the mouth opens.
	const mouth = new THREE.PlaneGeometry(1, 1, 24, 4);
	const vertices = mouth.attributes.position;
	if (vertices instanceof THREE.BufferAttribute) vertices.setUsage(THREE.DynamicDrawUsage);
	mouth.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, -0.22, 0.445), 0.29);
	const uv = mouth.attributes.uv;
	const tooth = box(0.072, 0.059, 0.032, 0.014, mat(0xfff4d8, 0.39));
	tooth.rotation.z = 0.09;
	const tongue = oval(0.068, 0.03, 0.022, mat(0xf87574));
	root.add(new THREE.Mesh(mouth, mat(0x51212b)), tooth, tongue);

	return makeRig(
		root,
		({ blinkL, blinkR, lookX, lookY, browUp, browL, browR, smile, pucker, jaw }) => {
			left(blinkL, lookX, lookY, 0.044 * browUp + 0.027 * browL);
			right(blinkR, lookX, lookY, 0.044 * browUp + 0.027 * browR);
			sprout.rotation.z = -0.09 + 0.14 * jaw - 0.11 * browUp;
			const halfWidth = 0.141 + 0.055 * smile - 0.062 * pucker;
			const lip = -0.169 + 0.023 * jaw;
			const opening = 0.032 + 0.153 * jaw + 0.037 * pucker;
			for (let i = 0; i < vertices.count; i++) {
				const u = uv.getX(i) * 2 - 1;
				const x = u * halfWidth;
				const top = lip + u * u * (0.023 + 0.047 * smile - 0.047 * jaw);
				const y = top - (1 - uv.getY(i)) * opening * Math.sqrt(Math.max(0.0025, 1 - u * u));
				vertices.setXYZ(i, x, y, faceZ(x, y) + 0.007);
			}
			vertices.needsUpdate = true;
			mouth.computeVertexNormals();
			tooth.position.set(-0.017, lip - 0.014, faceZ(-0.017, lip - 0.014) + 0.013);
			tooth.rotation.x = 0.24;
			tooth.scale.y = 0.86 + 0.14 * jaw;
			tongue.visible = jaw > 0.24;
			tongue.scale.set(halfWidth * 5, Math.max(0.01, jaw - 0.24), 1);
			const tongueY = lip - opening + 0.032 * jaw;
			tongue.position.set(0, tongueY, faceZ(0, tongueY) + 0.007);
			tongue.rotation.x = -tongueY * 1.7;
		},
	);
}
