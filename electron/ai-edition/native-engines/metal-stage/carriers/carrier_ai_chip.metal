// Carrier: ai-chip (ceramic substrate + raised IHS lid + protruding perimeter metallic contacts + luminous seam)
// Geometry surface invariants (sdRoundBox outer half-extents = b + r):
// - Substrate top surface: Z=+0.048 (b=(0.740, 0.740, 0.030), r=0.018)
// - Perimeter metallic contact pads (matId=1): top surface at Z=+0.066 (protrudes +0.018 above substrate)
// - Energy seam (matId=4): top surface at Z=+0.068 (protrudes +0.020 above substrate)
// - Brushed IHS lid (matId=1, faceMask=1): top surface at Z=+0.108 (protrudes +0.060 above substrate)

inline HitResult mapCarrier(float3 p, float tNorm, constant StageUniform& u) {
	(void)tNorm;
	(void)u;
	// Ceramic substrate: outer Z = ±0.048
	const float subTopZ = 0.048f;
	float subD = sdRoundBox(p, float3(0.740f, 0.740f, 0.030f), 0.018f);
	HitResult sub = { subD, 0, float2(0.5f), 0.0f };

	// Metallic integrated heat spreader (IHS) raised cleanly above substrate:
	// center Z=+0.066, half-extent Z=0.026+0.016=0.042 -> top surface Z=+0.108
	float3 ihsP = p - float3(0.0f, 0.0f, 0.066f);
	float ihsD = sdRoundBox(ihsP, float3(0.510f, 0.510f, 0.026f), 0.016f);
	HitResult ihs = { ihsD, 1, float2(0.5f), 0.0f };
	if (ihsP.z > 0.0f && abs(ihsP.x) < 0.46f && abs(ihsP.y) < 0.46f) {
		ihs.uv = float2((ihsP.x / 0.46f) * 0.5f + 0.5f, 0.5f - (ihsP.y / 0.46f) * 0.5f);
		ihs.faceMask = 1.0f;
	}

	// Perimeter accent energy seam around the IHS base:
	// center Z=+0.052, half-extent Z=0.010+0.006=0.016 -> top surface Z=+0.068 (above subTopZ=0.048)
	float3 seamP = p - float3(0.0f, 0.0f, 0.052f);
	float seamD = max(
		sdRoundBox(seamP, float3(0.579f, 0.579f, 0.010f), 0.006f),
		-sdRoundBox(seamP, float3(0.538f, 0.538f, 0.024f), 0.006f)
	);
	HitResult seam = { seamD, 4, float2(0.5f), 0.0f };

	// Raised metallic contact pads along outer perimeter ring [0.61, 0.72]:
	// center Z=+0.056, half-extent Z=0.010 -> top surface Z=+0.066 (above subTopZ=0.048)
	float padSpace = 0.080f;
	float2 cell = abs(fract(p.xy / padSpace + 0.5f) - 0.5f) * padSpace;
	float padXY = max(cell.x - 0.024f, cell.y - 0.024f);
	float ringMask = max(
		sdBox2D(p.xy, float2(0.715f, 0.715f), 0.015f),
		-sdBox2D(p.xy, float2(0.615f, 0.615f), 0.015f)
	);
	float padZ = abs(p.z - (subTopZ + 0.008f)) - 0.010f; // spans [0.046, 0.066]
	float padsD = max(max(ringMask, padZ), padXY);
	HitResult pads = { padsD, 1, float2(0.5f), 0.0f };

	HitResult res = opUnion(sub, ihs);
	res = opUnion(res, seam);
	res = opUnion(res, pads);
	return res;
}
