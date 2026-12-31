// Optical Fresnel, SDF soft self-shadowing, local AO, studio specular shading,
// and textured glass coating.
// Numerical safety invariant: never pass a potentially negative base to pow().

inline float fresnelSchlick(float cosTheta, float f0) {
	float x = clamp01(1.0f - cosTheta);
	float x2 = x * x;
	return f0 + (1.0f - f0) * (x2 * x2 * x);
}

// Bounded SDF soft shadow raymarch with normal-offset bias to prevent self-intersection.
// Degrades gracefully on draft sample counts (samples <= 4 -> 4 steps; standard/high -> 10 steps).
inline float evalSoftShadow(
	float3 origin,
	float3 lightDir,
	float subT,
	constant StageUniform& u
) {
	int maxSteps = u.samples <= 4.5f ? 4 : 10;
	float t = 0.018f;
	float res = 1.0f;
	for (int i = 0; i < maxSteps; i++) {
		float d = mapCarrier(origin + lightDir * t, subT, u).dist;
		if (d < 0.0012f) return 0.18f;
		res = min(res, clamp(10.0f * d / max(t, 0.01f), 0.18f, 1.0f));
		t += clamp(d, 0.015f, 0.14f);
		if (t > 1.25f) break;
	}
	return clamp(res, 0.18f, 1.0f);
}

// Short-range SDF ambient occlusion for crevices (camera bump, laptop hinge, chip steps, spine).
inline float evalAmbientOcclusion(
	float3 pos,
	float3 normal,
	float subT,
	constant StageUniform& u
) {
	int steps = u.samples <= 4.5f ? 2 : 3;
	float occ = 0.0f;
	float weight = 1.0f;
	for (int i = 1; i <= steps; i++) {
		float h = 0.015f + 0.038f * float(i);
		float d = mapCarrier(pos + normal * h, subT, u).dist;
		occ += max(0.0f, h - d) * weight;
		weight *= 0.6f;
	}
	return clamp(1.0f - 2.6f * occ, 0.35f, 1.0f);
}

inline float3 shadeHit(
	float3 pos,
	float3 normal,
	float3 viewDir,
	HitResult hit,
	float subT,
	constant StageUniform& u,
	texture2d<float, access::sample> surfaceTex
) {
	SurfaceMaterial mat = presetMaterial(u.materialPreset, hit.matId, u);
	float ndv = max(dot(normal, viewDir), 0.001f);
	float3 reflDir = reflect(-viewDir, normal);
	float3 envRefl = evalStudioEnvironment(reflDir, u);

	// Procedural brushed micro-anisotropy along X
	float grainLines = sin(pos.y * 240.0f) * 0.015f;
	float rough = clamp(mat.roughness + grainLines, 0.04f, 0.95f);

	// Key & rim directional lights with self-shadow occlusion
	float3 lKey = normalize(float3(0.45f, 0.78f, 0.62f));
	float3 lRim = normalize(float3(-0.72f, 0.35f, 0.42f));
	float3 hKey = normalize(lKey + viewDir);
	float3 hRim = normalize(lRim + viewDir);

	float3 shadowOrigin = pos + normal * 0.008f;
	float keyShadow = evalSoftShadow(shadowOrigin, lKey, subT, u);
	float rimShadow = evalSoftShadow(shadowOrigin, lRim, subT, u);
	float ao = evalAmbientOcclusion(pos, normal, subT, u);

	float diffKey = max(dot(normal, lKey), 0.0f) * keyShadow;
	float diffRim = max(dot(normal, lRim), 0.0f) * rimShadow;
	float specExp = mix(220.0f, 16.0f, rough * rough);
	float specKey = pow(max(dot(normal, hKey), 0.0f), specExp) * keyShadow;
	float specRim = pow(max(dot(normal, hRim), 0.0f), specExp * 0.65f) * rimShadow;

	float f0 = mix(0.04f, 0.92f, mat.metallic);
	float fresnel = fresnelSchlick(ndv, f0);
	float coatFresnel = fresnelSchlick(ndv, 0.045f) * mat.clearcoat;

	float3 baseColor = mat.albedo;
	float3 emissive = float3(0.0f);

	// Front-face texture sampling with glass Fresnel & studio sweep reflection
	if (hit.faceMask > 0.5f) {
		if (u.hasTexture != 0) {
			constexpr sampler texSampler(coord::normalized, address::clamp_to_edge, filter::linear);
			float2 baseUv = clamp(hit.uv, float2(0.001f), float2(0.999f));
			float2 uvMin = clamp(u.uvRect.xy, float2(0.0f), float2(1.0f));
			float2 uvMax = clamp(u.uvRect.zw, float2(0.0f), float2(1.0f));
			float2 mappedUv = (uvMax.x > uvMin.x + 1e-4f && uvMax.y > uvMin.y + 1e-4f)
				? mix(uvMin, uvMax, baseUv)
				: baseUv;
			float4 texSample = surfaceTex.sample(texSampler, mappedUv);
			float3 texRgb = mix(baseColor, texSample.rgb, texSample.a);
			if (u.carrierId == 3) {
				// AI chip top IHS: metallic laser-etched sheen
				baseColor = mix(mat.albedo * 0.85f, texRgb * 1.15f, 0.72f);
			} else if (u.carrierId == 4) {
				// Book cover: matte paper fiber response
				baseColor = texRgb;
			} else {
				// Glass card / iPhone / MacBook: crisp display/print under anti-reflective glass
				baseColor = texRgb * 0.35f;
				emissive = texRgb * 0.78f;
			}
		} else {
			// Fallback procedural studio graphic when no texture is provided (NaN-safe squaring)
			float2 p = hit.uv - 0.5f;
			float ringDelta = (length(p) - 0.24f) * 18.0f;
			float ring = exp(-(ringDelta * ringDelta));
			float glow = exp(-dot(p, p) * 7.0f) * 0.35f;
			emissive = u.accentColor.rgb * (ring * 0.95f + glow) + float3(0.04f, 0.05f, 0.08f);
		}
	}

	if (hit.matId == 4) {
		emissive += u.accentColor.rgb * 0.85f;
	}

	// Frosted glass refraction tint on glass-card body
	float3 refracted = float3(0.0f);
	if (u.materialPreset == 3 && hit.matId == 0) {
		float3 refrDir = refract(-viewDir, normal, 1.0f / mat.ior);
		refracted = evalStudioEnvironment(refrDir, u) * float3(0.75f, 0.82f, 0.92f) * 0.42f * ao;
	}

	float3 diffuse = baseColor * (1.0f - mat.metallic * 0.85f) * (0.22f * ao + diffKey * 0.85f + diffRim * 0.35f);
	float3 specColor = mix(float3(1.0f), baseColor, mat.metallic);
	float3 specular = specColor * (specKey * 1.45f + specRim * 0.55f) + envRefl * mix(fresnel * 0.65f, 0.85f, mat.metallic) * (1.0f - rough * 0.6f) * ao;
	float3 coat = envRefl * coatFresnel * 0.55f * ao + float3(1.0f) * pow(max(dot(normal, hKey), 0.0f), 320.0f) * mat.clearcoat * 0.9f * keyShadow;

	// Soft moving studio light sweep across front glass (NaN-safe x*x instead of pow(x, 2))
	float sweepPos = mix(-0.9f, 0.9f, easeInOutCubic(subT));
	float sweepDelta = (pos.x * 0.8f + pos.y * 0.45f - sweepPos) * 4.5f;
	float sweep = exp(-(sweepDelta * sweepDelta)) * hit.faceMask * mat.clearcoat * 0.22f * keyShadow;

	return max(float3(0.0f), diffuse + specular + coat + refracted + emissive + float3(sweep));
}
