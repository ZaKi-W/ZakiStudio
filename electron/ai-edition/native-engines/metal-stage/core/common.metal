#include <metal_stdlib>
using namespace metal;

struct StageUniform {
	float w;
	float h;
	float tNorm;
	float samples;
	float jitterX;
	float jitterY;
	float grain;
	float phase;
	int carrierId;
	int cameraRigId;
	int materialPreset;
	int hasTexture;
	float4 bgColor;
	float4 accentColor;
	float aspectRatio;
	float shutterSpan;
	float _pad0;
	float _pad1;
	float4 uvRect;
};

struct HitResult {
	float dist;
	int matId;       // 0=body, 1=frame/bevel, 2=screen/face, 3=glass/lens, 4=accent/glow
	float2 uv;       // [0,1]^2 local surface UV for texture mapping
	float faceMask;  // 1.0 when on texture-receiving front surface
};

inline float clamp01(float x) {
	return clamp(x, 0.0f, 1.0f);
}

inline float3 clamp01(float3 x) {
	return clamp(x, float3(0.0f), float3(1.0f));
}

inline float smooth01(float x) {
	float t = clamp01(x);
	return t * t * (3.0f - 2.0f * t);
}

inline float easeInOutCubic(float x) {
	float t = clamp01(x);
	return t < 0.5f ? 4.0f * t * t * t : 1.0f - pow(-2.0f * t + 2.0f, 3.0f) * 0.5f;
}

inline float easeOutCubic(float x) {
	float t = 1.0f - clamp01(x);
	return 1.0f - t * t * t;
}

inline float3x3 rotX(float a) {
	float c = cos(a), s = sin(a);
	return float3x3(float3(1, 0, 0), float3(0, c, s), float3(0, -s, c));
}

inline float3x3 rotY(float a) {
	float c = cos(a), s = sin(a);
	return float3x3(float3(c, 0, -s), float3(0, 1, 0), float3(s, 0, c));
}

inline float3x3 rotZ(float a) {
	float c = cos(a), s = sin(a);
	return float3x3(float3(c, s, 0), float3(-s, c, 0), float3(0, 0, 1));
}

inline float sdRoundBox(float3 p, float3 b, float r) {
	float3 q = abs(p) - b;
	return length(max(q, 0.0f)) + min(max(q.x, max(q.y, q.z)), 0.0f) - r;
}

inline float sdBox2D(float2 p, float2 b, float r) {
	float2 q = abs(p) - b;
	return length(max(q, 0.0f)) + min(max(q.x, q.y), 0.0f) - r;
}

inline float sdCylinderZ(float3 p, float r, float h) {
	float2 d = abs(float2(length(p.xy), p.z)) - float2(r, h);
	return min(max(d.x, d.y), 0.0f) + length(max(d, 0.0f));
}

inline float hash21(float2 p) {
	p = fract(p * float2(123.34f, 456.21f));
	p += dot(p, p + 45.32f);
	return fract(p.x * p.y);
}

inline HitResult opUnion(HitResult a, HitResult b) {
	return a.dist < b.dist ? a : b;
}
