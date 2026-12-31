// Physical PBR surface presets and optical Fresnel glass coating.

struct SurfaceMaterial {
	float3 albedo;
	float metallic;
	float roughness;
	float clearcoat;
	float ior;
};

inline SurfaceMaterial presetMaterial(int preset, int matId, constant StageUniform& u) {
	SurfaceMaterial m;
	// Base body defaults by preset:
	// 0=silver-alu, 1=space-black, 2=natural-titanium, 3=frosted-glass, 4=matte-cream
	if (preset == 0) {
		m = { float3(0.76f, 0.78f, 0.81f), 0.92f, 0.22f, 0.25f, 1.5f };
	} else if (preset == 1) {
		m = { float3(0.11f, 0.12f, 0.14f), 0.88f, 0.26f, 0.35f, 1.5f };
	} else if (preset == 2) {
		m = { float3(0.58f, 0.56f, 0.52f), 0.90f, 0.28f, 0.20f, 1.5f };
	} else if (preset == 3) {
		m = { float3(0.74f, 0.78f, 0.84f), 0.18f, 0.16f, 0.85f, 1.52f };
	} else {
		m = { float3(0.90f, 0.88f, 0.84f), 0.06f, 0.62f, 0.10f, 1.45f };
	}

	if (matId == 1) {
		// Chamfered brushed metal bezel
		m.albedo = mix(m.albedo, float3(0.84f, 0.86f, 0.90f), 0.55f);
		m.metallic = 0.95f;
		m.roughness = 0.16f;
		m.clearcoat = 0.45f;
	} else if (matId == 2) {
		// Display or textured front face under protective glass
		m.albedo = float3(0.06f, 0.07f, 0.09f);
		m.metallic = 0.05f;
		m.roughness = 0.08f;
		m.clearcoat = 0.95f;
		m.ior = 1.52f;
	} else if (matId == 3) {
		// Optical lens / frosted glass rim
		m.albedo = float3(0.16f, 0.20f, 0.26f);
		m.metallic = 0.12f;
		m.roughness = 0.06f;
		m.clearcoat = 1.0f;
		m.ior = 1.58f;
	} else if (matId == 4) {
		// Accent energy seam / etched highlight
		m.albedo = u.accentColor.rgb;
		m.metallic = 0.7f;
		m.roughness = 0.18f;
		m.clearcoat = 0.6f;
	}
	return m;
}
