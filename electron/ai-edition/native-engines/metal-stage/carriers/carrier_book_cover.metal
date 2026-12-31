// Carrier: book-cover (hardcover book + curved spine + paper page stack + front cover UV)

inline HitResult mapCarrier(float3 p, float tNorm, constant StageUniform& u) {
	(void)tNorm;
	float ar = clamp(u.aspectRatio > 0.1f ? u.aspectRatio : 0.72f, 0.55f, 0.95f);
	float halfH = 0.84f;
	float halfW = halfH * ar;
	float halfD = 0.095f;

	// Outer hardcover shell
	float coverD = sdRoundBox(p, float3(halfW, halfH, halfD), 0.020f);

	// Recessed paper block visible along +X, +Y, -Y edges
	float3 pageP = p - float3(0.018f, 0.0f, 0.0f);
	float pageD = sdRoundBox(pageP, float3(halfW - 0.010f, halfH - 0.022f, halfD - 0.016f), 0.006f);
	// Carve out outer cover on the right side so the stacked paper edges show
	float carvedCover = max(
		coverD,
		-sdRoundBox(p - float3(halfW * 0.52f, 0.0f, 0.0f), float3(halfW * 0.55f, halfH - 0.024f, halfD - 0.018f), 0.004f)
	);

	// Curved spine ridge along -X edge
	float spineD = sdCylinderZ(
		float3(p.x + halfW - 0.01f, p.z, p.y),
		halfD * 1.02f,
		halfH - 0.012f
	);
	float hardCoverD = min(carvedCover, spineD);

	HitResult cover = { hardCoverD, 0, float2(0.5f), 0.0f };
	if (p.z > 0.0f && p.x > -halfW + 0.04f && p.x < halfW - 0.02f && abs(p.y) < halfH - 0.025f) {
		cover.uv = float2(
			(p.x - (-halfW + 0.04f)) / max(0.01f, (2.0f * halfW - 0.06f)),
			0.5f - (p.y / (halfH - 0.025f)) * 0.5f
		);
		cover.matId = 2;
		cover.faceMask = 1.0f;
	}

	// Page stack uses matte cream paper tone
	HitResult pages = { pageD, 4, float2(0.5f), 0.0f };
	return opUnion(cover, pages);
}
