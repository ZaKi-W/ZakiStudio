// Carrier: glass-card (frosted glass slab + chamfered brushed metal bezel + front UV)

inline HitResult mapCarrier(float3 p, float tNorm, constant StageUniform& u) {
	float ar = clamp(u.aspectRatio > 0.1f ? u.aspectRatio : 1.6f, 0.55f, 2.2f);
	float halfH = ar >= 1.0f ? 0.62f : 0.78f;
	float halfW = halfH * ar;
	float halfD = 0.032f;

	// Subtle breathing hover
	p.y -= sin(tNorm * 6.28318f) * 0.015f;

	float bodyD = sdRoundBox(p, float3(halfW, halfH, halfD), 0.045f);
	float bezelD = max(
		sdRoundBox(p, float3(halfW + 0.014f, halfH + 0.014f, halfD - 0.004f), 0.052f),
		-sdRoundBox(p, float3(halfW - 0.024f, halfH - 0.024f, halfD + 0.06f), 0.030f)
	);

	HitResult res;
	if (bezelD < bodyD) {
		res = { bezelD, 1, float2(0.5f), 0.0f };
	} else {
		float2 uv = float2(
			(p.x / max(0.01f, halfW * 0.92f)) * 0.5f + 0.5f,
			0.5f - (p.y / max(0.01f, halfH * 0.92f)) * 0.5f
		);
		float inFace = step(0.0f, p.z) * step(0.02f, uv.x) * step(uv.x, 0.98f) * step(0.02f, uv.y) * step(uv.y, 0.98f);
		res = { bodyD, inFace > 0.5f ? 2 : 0, uv, inFace };
	}
	return res;
}
