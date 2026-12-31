// Studio lighting rig: softbox strips, overhead rim light, and subtle backdrop gradient.

inline float3 evalStudioBackdrop(float2 uv, constant StageUniform& u) {
	float2 centered = uv - 0.5f;
	float radial = length(centered * float2(1.1f, 1.35f));
	float3 base = u.bgColor.rgb;
	float3 lift = base + float3(0.045f, 0.05f, 0.065f) * exp(-radial * radial * 2.6f);
	float horizon = smoothstep(0.65f, -0.35f, centered.y) * 0.025f;
	return max(float3(0.0f), lift + horizon);
}

inline float3 evalStudioEnvironment(float3 dir, constant StageUniform& u) {
	float3 d = normalize(dir);
	float3 env = mix(u.bgColor.rgb * 0.45f, u.bgColor.rgb * 1.45f + float3(0.06f), clamp01(d.y * 0.5f + 0.5f));

	// Key overhead softbox strip
	float keyStrip = smoothstep(0.62f, 0.94f, d.y) * smoothstep(0.55f, 0.08f, abs(d.x - 0.18f));
	env += float3(1.9f, 1.95f, 2.05f) * keyStrip;

	// Left cool rim strip
	float leftStrip = smoothstep(0.55f, 0.92f, -d.x) * smoothstep(0.45f, 0.05f, abs(d.y - 0.12f));
	env += mix(float3(0.95f, 1.05f, 1.25f), u.accentColor.rgb * 1.4f, 0.25f) * leftStrip;

	// Right warm fill strip
	float rightStrip = smoothstep(0.58f, 0.93f, d.x) * smoothstep(0.5f, 0.05f, abs(d.y + 0.05f));
	env += float3(1.15f, 1.08f, 1.0f) * rightStrip;

	// Subtle floor bounce
	float bounce = smoothstep(0.2f, -0.8f, d.y) * 0.18f;
	env += (u.bgColor.rgb + float3(0.05f)) * bounce;
	return env;
}
