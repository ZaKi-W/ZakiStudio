// 5 parametric studio camera rigs:
// 0=flip-reveal, 1=macro-pullback, 2=orbit-hero, 3=float-tilt, 4=push-into-screen

inline void evalCameraRay(
	float2 ndc,
	float tNorm,
	float screenAspect,
	constant StageUniform& u,
	thread float3& ro,
	thread float3& rd
) {
	float e = easeInOutCubic(tNorm);
	// Auto-frame portrait vs landscape so the carrier fills the viewport cleanly.
	float portraitScale = screenAspect < 1.0f ? (1.0f / max(0.55f, screenAspect)) * 0.86f : 1.0f;

	float yaw = 0.0f;
	float pitch = 0.0f;
	float dist = 3.25f * portraitScale;
	float fov = 1.65f;
	float3 target = float3(0.0f);

	if (u.cameraRigId == 0) {
		// flip-reveal: 180-deg studio flip from rear/side edge into crisp front hero pose
		yaw = mix(3.14159f * 0.92f, 0.06f, easeOutCubic(tNorm));
		pitch = mix(-0.22f, 0.04f, e);
		dist = mix(3.75f, 3.05f, easeOutCubic(tNorm)) * portraitScale;
	} else if (u.cameraRigId == 1) {
		// macro-pullback: intimate close-up pulling back to full object showcase
		yaw = mix(-0.42f, 0.14f, e);
		pitch = mix(0.24f, 0.06f, e);
		dist = mix(1.65f, 3.35f, e) * portraitScale;
		target = float3(mix(0.22f, 0.0f, e), mix(0.16f, 0.0f, e), 0.0f);
	} else if (u.cameraRigId == 2) {
		// orbit-hero: restrained 35-deg studio orbit highlighting bevel specular sweep
		yaw = mix(-0.34f, 0.34f, e);
		pitch = mix(0.10f, 0.05f, sin(tNorm * 3.14159f));
		dist = 3.15f * portraitScale;
	} else if (u.cameraRigId == 3) {
		// float-tilt: zero-gravity subtle hover and damped tilt
		yaw = sin(tNorm * 6.28318f) * 0.14f;
		pitch = cos(tNorm * 6.28318f) * 0.07f;
		dist = 3.10f * portraitScale;
		target = float3(0.0f, sin(tNorm * 6.28318f) * 0.045f, 0.0f);
	} else {
		// push-into-screen: steady acceleration straight into the front surface
		float p = tNorm * tNorm * (2.2f - 1.2f * tNorm);
		yaw = mix(0.18f, 0.0f, easeOutCubic(tNorm));
		pitch = mix(0.08f, 0.0f, easeOutCubic(tNorm));
		dist = mix(3.20f, 0.62f, p) * portraitScale;
	}

	float3x3 camRot = rotY(yaw) * rotX(pitch);
	ro = target + camRot * float3(0.0f, 0.0f, dist);
	float3 forward = normalize(target - ro);
	float3 right = normalize(cross(forward, float3(0.0f, 1.0f, 0.0f)));
	float3 up = cross(right, forward);
	rd = normalize(forward * fov + right * ndc.x + up * ndc.y);
}
