// Carrier: macbook (unibody aluminum base + animated hinged 16:10 display)

inline HitResult mapCarrier(float3 p, float tNorm, constant StageUniform& u) {
	(void)u;
	// Center the laptop vertically
	p.y += 0.28f;

	float baseW = 0.96f;
	float baseD = 0.64f;
	float baseH = 0.026f;

	// Unibody base lying on XZ plane
	float3 bp = p - float3(0.0f, 0.0f, 0.0f);
	float baseDist = sdRoundBox(bp, float3(baseW, baseH, baseD), 0.016f);

	// Recessed dark keyboard deck on top of base
	float kbMask = sdBox2D(bp.xz - float2(0.0f, -0.06f), float2(baseW * 0.80f, baseD * 0.42f), 0.02f);
	HitResult base = { baseDist, (bp.y > 0.0f && kbMask < 0.0f) ? 3 : 0, float2(0.5f), 0.0f };

	// Hinged lid opening smoothly from 18 deg to 105 deg with tNorm
	float openAngle = mix(0.32f, 1.82f, easeOutCubic(clamp01(tNorm * 1.15f)));
	float3 hingeOrigin = float3(0.0f, baseH, -baseD + 0.02f);
	float3 lp = p - hingeOrigin;
	// Rotate around X so lid swings upward from closed (+Z) toward open (+Y)
	lp = rotX(openAngle - 1.5708f) * lp;
	float lidW = baseW;
	float lidH = baseW / 1.6f; // 16:10 display ratio
	float lidT = 0.016f;
	float3 lidLocal = lp - float3(0.0f, lidH, 0.0f);
	float lidDist = sdRoundBox(lidLocal, float3(lidW, lidH, lidT), 0.014f);

	HitResult lid = { lidDist, 1, float2(0.5f), 0.0f };
	if (lidLocal.z > 0.0f) {
		float sw = lidW - 0.045f;
		float sh = lidH - 0.045f;
		if (abs(lidLocal.x) < sw && abs(lidLocal.y) < sh) {
			float2 uv = float2(
				(lidLocal.x / sw) * 0.5f + 0.5f,
				0.5f - (lidLocal.y / sh) * 0.5f
			);
			lid.matId = 2;
			lid.uv = uv;
			lid.faceMask = 1.0f;
		}
	}
	return opUnion(base, lid);
}
