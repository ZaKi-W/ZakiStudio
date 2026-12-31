// Carrier: iphone (CNC rounded metal body + rear triple-lens plateau protruding past rear face + rounded front screen UV)
// Geometry surface invariants (sdRoundBox outer half-extents = b + r):
// - Body outer surface: X=±0.480, Y=±0.960, Z=±0.064 (b=(0.456, 0.936, 0.040), r=0.024)
// - Rear camera plateau (-Z face): outer surface at Z=-0.102 (protrudes 0.038 past Z=-0.064)
// - Rear triple optical lenses (-Z face): outer surface at Z=-0.130 (protrudes 0.028 past plateau)

inline HitResult mapCarrier(float3 p, float tNorm, constant StageUniform& u) {
	(void)tNorm;
	(void)u;
	const float bodyR = 0.024f;
	const float3 bodyB = float3(0.456f, 0.936f, 0.040f); // outer Z = ±0.064
	const float outerW = bodyB.x + bodyR;                // 0.480
	const float outerH = bodyB.y + bodyR;                // 0.960
	const float outerD = bodyB.z + bodyR;                // 0.064

	float bodyD = sdRoundBox(p, bodyB, bodyR);
	float railD = max(
		sdRoundBox(p, float3(bodyB.x + 0.004f, bodyB.y + 0.004f, bodyB.z - 0.008f), bodyR),
		-sdRoundBox(p, float3(bodyB.x - 0.012f, bodyB.y - 0.012f, outerD + 0.04f), bodyR * 0.7f)
	);

	// Rear camera plateau on -Z face: center Z=-0.074, half-extent Z=0.014+0.014=0.028 -> outer Z=-0.102
	float3 camP = p - float3(-0.15f, 0.56f, -outerD - 0.010f);
	float plateauD = sdRoundBox(camP, float3(0.186f, 0.196f, 0.014f), 0.014f);

	// Rear triple optical lenses protruding cleanly past the plateau (-0.102 -> -0.130)
	float lensCenterZ = -0.114f; // half-height 0.016 -> outer Z = -0.130
	float lens1 = sdCylinderZ(p - float3(-0.23f, 0.64f, lensCenterZ), 0.060f, 0.016f);
	float lens2 = sdCylinderZ(p - float3(-0.23f, 0.48f, lensCenterZ), 0.060f, 0.016f);
	float lens3 = sdCylinderZ(p - float3(-0.07f, 0.56f, lensCenterZ), 0.060f, 0.016f);
	float lensesD = min(lens1, min(lens2, lens3));

	HitResult body = { bodyD, 0, float2(0.5f), 0.0f };
	// Front display mask on +Z face with rounded corners and pill cutout
	if (p.z > 0.0f) {
		float sw = outerW - 0.036f;
		float sh = outerH - 0.036f;
		float screenMask = sdBox2D(p.xy, float2(sw, sh), 0.068f);
		float pill = sdBox2D(p.xy - float2(0.0f, outerH - 0.105f), float2(0.095f, 0.018f), 0.018f);
		if (screenMask < 0.0f && pill > 0.0f) {
			float2 uv = float2(
				(p.x / sw) * 0.5f + 0.5f,
				0.5f - (p.y / sh) * 0.5f
			);
			body.matId = 2;
			body.uv = uv;
			body.faceMask = 1.0f;
		}
	}

	HitResult res = opUnion(body, { railD, 1, float2(0.5f), 0.0f });
	res = opUnion(res, { plateauD, 1, float2(0.5f), 0.0f });
	res = opUnion(res, { lensesD, 3, float2(0.5f), 0.0f });
	return res;
}
