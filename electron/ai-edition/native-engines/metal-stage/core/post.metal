// ACES filmic tone mapping, sRGB transfer, and subtle deterministic film grain.

inline float3 acesFilm(float3 x) {
	const float a = 2.51f;
	const float b = 0.03f;
	const float c = 2.43f;
	const float d = 0.59f;
	const float e = 0.14f;
	return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0f, 1.0f);
}

inline float3 linearToSrgb(float3 c) {
	float3 lo = c * 12.92f;
	float3 hi = 1.055f * pow(max(c, float3(0.0f)), float3(1.0f / 2.4f)) - 0.055f;
	return select(hi, lo, c <= 0.0031308f);
}

kernel void renderStageKernel(
	texture2d<float, access::write> outTex [[texture(0)]],
	texture2d<float, access::sample> surfaceTex [[texture(1)]],
	constant StageUniform& u [[buffer(0)]],
	uint2 gid [[thread_position_in_grid]]
) {
	if (gid.x >= uint(u.w) || gid.y >= uint(u.h)) return;

	int sampleCount = max(1, min(64, int(u.samples)));
	float3 accum = float3(0.0f);

	for (int s = 0; s < sampleCount; s++) {
		float frac = (float(s) + 0.5f) / float(sampleCount);
		float subT = clamp01(u.tNorm + (frac - 0.5f) * u.shutterSpan);

		// Sub-pixel deterministic jitter (R2 low-discrepancy sequence)
		float jx = fract(0.5f + 0.75487766f * float(s + 1) + u.jitterX) - 0.5f;
		float jy = fract(0.5f + 0.56984029f * float(s + 1) + u.jitterY) - 0.5f;

		float2 uv = (float2(gid) + 0.5f + float2(jx, jy)) / float2(u.w, u.h);
		float2 ndc = uv * 2.0f - 1.0f;
		ndc.y = -ndc.y;
		float aspect = u.w / max(1.0f, u.h);
		ndc.x *= aspect;

		float3 ro, rd;
		evalCameraRay(ndc, subT, aspect, u, ro, rd);

		// Raymarch SDF carrier
		float tRay = 0.0f;
		HitResult hit = { 100.0f, 0, float2(0.5f), 0.0f };
		bool didHit = false;
		for (int step = 0; step < 84; step++) {
			float3 p = ro + rd * tRay;
			hit = mapCarrier(p, subT, u);
			if (hit.dist < 0.0012f) {
				didHit = true;
				break;
			}
			tRay += hit.dist * 0.85f;
			if (tRay > 14.0f) break;
		}

		float3 color = evalStudioBackdrop(uv, u);
		if (didHit) {
			float3 pos = ro + rd * tRay;
			float2 e = float2(0.0015f, 0.0f);
			float3 n = normalize(float3(
				mapCarrier(pos + e.xyy, subT, u).dist - mapCarrier(pos - e.xyy, subT, u).dist,
				mapCarrier(pos + e.yxy, subT, u).dist - mapCarrier(pos - e.yxy, subT, u).dist,
				mapCarrier(pos + e.yyx, subT, u).dist - mapCarrier(pos - e.yyx, subT, u).dist
			));
			float3 shaded = shadeHit(pos, n, -rd, hit, subT, u, surfaceTex);
			// Subtle depth fog into studio backdrop
			float fog = clamp01((tRay - 6.5f) / 7.5f);
			color = mix(shaded, color, fog * 0.35f);
		}
		accum += color;
	}

	float3 col = accum / float(sampleCount);
	col = acesFilm(col * 1.08f);
	col = linearToSrgb(col);

	// Subtle deterministic film grain
	float n = (hash21(float2(gid) + u.phase * 13.7f) - 0.5f) * 0.018f * u.grain;
	col = clamp01(col + n);

	outTex.write(float4(col, 1.0f), gid);
}

struct ProbeRayInput {
	float4 origin;
	float4 dir;
};

struct ProbeRayOutput {
	float4 hitPos;   // xyz=hit position, w=1 if hit else 0
	int matId;
	float faceMask;
	float dist;
	float _pad;
};

kernel void probeSurfaceKernel(
	device const ProbeRayInput* rays [[buffer(0)]],
	device ProbeRayOutput* results [[buffer(1)]],
	constant StageUniform& u [[buffer(2)]],
	uint tid [[thread_position_in_grid]]
) {
	float3 ro = rays[tid].origin.xyz;
	float3 rd = normalize(rays[tid].dir.xyz);
	float tRay = 0.0f;
	HitResult hit = { 100.0f, -1, float2(0.0f), 0.0f };
	bool didHit = false;
	for (int step = 0; step < 160; step++) {
		float3 p = ro + rd * tRay;
		hit = mapCarrier(p, u.tNorm, u);
		if (hit.dist < 0.0005f) {
			didHit = true;
			break;
		}
		tRay += max(hit.dist * 0.7f, 0.0005f);
		if (tRay > 10.0f) break;
	}
	float3 hitP = ro + rd * tRay;
	results[tid].hitPos = float4(hitP, didHit ? 1.0f : 0.0f);
	results[tid].matId = didHit ? hit.matId : -1;
	results[tid].faceMask = didHit ? hit.faceMask : 0.0f;
	results[tid].dist = tRay;
	results[tid]._pad = 0.0f;
}
