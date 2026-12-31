#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <Metal/Metal.h>

#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

struct StageUniform {
	float w;
	float h;
	float tNorm;
	float samples;
	float jitterX;
	float jitterY;
	float grain;
	float phase;
	int32_t carrierId;
	int32_t cameraRigId;
	int32_t materialPreset;
	int32_t hasTexture;
	float bgColor[4];
	float accentColor[4];
	float aspectRatio;
	float shutterSpan;
	float _pad0;
	float _pad1;
	float uvRect[4];
};

static std::string jsonEscape(const std::string& input) {
	std::string out;
	out.reserve(input.size() + 8);
	for (unsigned char ch : input) {
		if (ch == '\\') out += "\\\\";
		else if (ch == '"') out += "\\\"";
		else if (ch == '\n') out += "\\n";
		else if (ch == '\r') out += "\\r";
		else if (ch == '\t') out += "\\t";
		else if (ch >= 0x20) out.push_back(static_cast<char>(ch));
	}
	return out;
}

static bool parseHexColor(const std::string& hex, float out[4]) {
	std::string s = hex;
	if (!s.empty() && s[0] == '#') s.erase(0, 1);
	if (s.size() != 6) return false;
	char* end = nullptr;
	unsigned long v = std::strtoul(s.c_str(), &end, 16);
	if (!end || *end != '\0') return false;
	float r = ((v >> 16) & 0xFF) / 255.0f;
	float g = ((v >> 8) & 0xFF) / 255.0f;
	float b = (v & 0xFF) / 255.0f;
	// Convert sRGB hex to linear light
	auto toLin = [](float c) { return c <= 0.04045f ? c / 12.92f : std::pow((c + 0.055f) / 1.055f, 2.4f); };
	out[0] = toLin(r);
	out[1] = toLin(g);
	out[2] = toLin(b);
	out[3] = 1.0f;
	return true;
}

static NSString* readTextFile(NSString* filePath, NSError** err) {
	return [NSString stringWithContentsOfFile:filePath encoding:NSUTF8StringEncoding error:err];
}

static id<MTLTexture> loadPngTexture(id<MTLDevice> device, const std::string& path, float* outAspect) {
	if (path.empty()) return nil;
	NSURL* url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:path.c_str()]];
	CGImageSourceRef src = CGImageSourceCreateWithURL((__bridge CFURLRef)url, nullptr);
	if (!src) return nil;
	CGImageRef img = CGImageSourceCreateImageAtIndex(src, 0, nullptr);
	CFRelease(src);
	if (!img) return nil;

	size_t w = CGImageGetWidth(img);
	size_t h = CGImageGetHeight(img);
	if (w == 0 || h == 0) {
		CGImageRelease(img);
		return nil;
	}
	if (outAspect && *outAspect <= 0.0f) {
		*outAspect = static_cast<float>(w) / static_cast<float>(h);
	}

	std::vector<uint8_t> rgba(w * h * 4, 0);
	CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
	CGContextRef ctx = CGBitmapContextCreate(
		rgba.data(),
		w,
		h,
		8,
		w * 4,
		cs,
		kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big
	);
	CGColorSpaceRelease(cs);
	if (!ctx) {
		CGImageRelease(img);
		return nil;
	}
	CGContextDrawImage(ctx, CGRectMake(0, 0, w, h), img);
	CGContextRelease(ctx);
	CGImageRelease(img);

	MTLTextureDescriptor* desc = [MTLTextureDescriptor
		texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm_sRGB
		width:w
		height:h
		mipmapped:NO];
	desc.usage = MTLTextureUsageShaderRead;
	id<MTLTexture> tex = [device newTextureWithDescriptor:desc];
	if (!tex) return nil;
	[tex replaceRegion:MTLRegionMake2D(0, 0, w, h)
		mipmapLevel:0
		withBytes:rgba.data()
		bytesPerRow:w * 4];
	return tex;
}

static id<MTLTexture> makeDummyTexture(id<MTLDevice> device) {
	MTLTextureDescriptor* desc = [MTLTextureDescriptor
		texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm_sRGB
		width:1
		height:1
		mipmapped:NO];
	desc.usage = MTLTextureUsageShaderRead;
	id<MTLTexture> tex = [device newTextureWithDescriptor:desc];
	uint8_t px[4] = { 0, 0, 0, 255 };
	[tex replaceRegion:MTLRegionMake2D(0, 0, 1, 1) mipmapLevel:0 withBytes:px bytesPerRow:4];
	return tex;
}

int main(int argc, char** argv) {
	@autoreleasepool {
		bool checkOnly = false;
		std::string probeRaySpec;
		std::string shaderDir;
		std::string carrier = "glass-card";
		std::string rig = "flip-reveal";
		std::string material = "frosted-glass";
		std::string texturePath;
		std::string bgHex = "#0D0E12";
		std::string accentHex = "#0D99FF";
		int width = 1920;
		int height = 1080;
		int frames = 60;
		int samples = 16;
		float grain = 0.25f;
		float aspectRatio = 0.0f;
		float uvRect[4] = { 0.0f, 0.0f, 1.0f, 1.0f };

		for (int i = 1; i < argc; i++) {
			std::string arg = argv[i];
			auto nextVal = [&]() -> std::string {
				return (i + 1 < argc) ? std::string(argv[++i]) : std::string();
			};
			if (arg == "--check") checkOnly = true;
			else if (arg == "--probe-ray") probeRaySpec = nextVal();
			else if (arg == "--shader-dir") shaderDir = nextVal();
			else if (arg == "--carrier") carrier = nextVal();
			else if (arg == "--rig") rig = nextVal();
			else if (arg == "--material") material = nextVal();
			else if (arg == "--texture") texturePath = nextVal();
			else if (arg == "--bg") bgHex = nextVal();
			else if (arg == "--accent") accentHex = nextVal();
			else if (arg == "--width") width = std::atoi(nextVal().c_str());
			else if (arg == "--height") height = std::atoi(nextVal().c_str());
			else if (arg == "--frames") frames = std::atoi(nextVal().c_str());
			else if (arg == "--samples") samples = std::atoi(nextVal().c_str());
			else if (arg == "--grain") grain = std::atof(nextVal().c_str());
			else if (arg == "--aspect") aspectRatio = std::atof(nextVal().c_str());
			else if (arg == "--uv") {
				std::string uvSpec = nextVal();
				float u0 = 0.0f, v0 = 0.0f, u1 = 1.0f, v1 = 1.0f;
				if (std::sscanf(uvSpec.c_str(), "%f,%f,%f,%f", &u0, &v0, &u1, &v1) == 4 &&
					u0 >= 0.0f && v0 >= 0.0f && u1 <= 1.0f && v1 <= 1.0f &&
					u1 > u0 + 1e-4f && v1 > v0 + 1e-4f) {
					uvRect[0] = u0;
					uvRect[1] = v0;
					uvRect[2] = u1;
					uvRect[3] = v1;
				}
			}
		}

		id<MTLDevice> device = MTLCreateSystemDefaultDevice();
		if (checkOnly) {
			if (!device) {
				std::printf("{\"available\":false,\"reason\":\"No Metal GPU device available\"}\n");
				return 0;
			}
			std::string devName = [(device.name ?: @"Apple Metal GPU") UTF8String];
			if (!shaderDir.empty()) {
				NSString* checkBaseDir = [NSString stringWithUTF8String:shaderDir.c_str()];
				NSArray<NSString*>* carriers = @[
					@"carriers/carrier_glass_card.metal",
					@"carriers/carrier_iphone.metal",
					@"carriers/carrier_macbook.metal",
					@"carriers/carrier_ai_chip.metal",
					@"carriers/carrier_book_cover.metal",
				];
				for (NSString* carrierRel in carriers) {
					NSArray<NSString*>* checkParts = @[
						@"core/common.metal",
						@"core/studio.metal",
						@"core/surface.metal",
						carrierRel,
						@"core/optics.metal",
						@"cameras/rig.metal",
						@"core/post.metal",
					];
					NSMutableString* checkSource = [NSMutableString string];
					for (NSString* rel in checkParts) {
						NSError* readErr = nil;
						NSString* full = [checkBaseDir stringByAppendingPathComponent:rel];
						NSString* text = readTextFile(full, &readErr);
						if (!text) {
							std::string msg = std::string("Missing shader ") + [rel UTF8String];
							std::printf(
								"{\"available\":false,\"device\":\"%s\",\"shadersCompiled\":false,\"reason\":\"%s\"}\n",
								jsonEscape(devName).c_str(),
								jsonEscape(msg).c_str()
							);
							return 0;
						}
						[checkSource appendString:text];
						[checkSource appendString:@"\n"];
					}
					NSError* checkCompileErr = nil;
					MTLCompileOptions* checkOpts = [MTLCompileOptions new];
					id<MTLLibrary> checkLib = [device newLibraryWithSource:checkSource options:checkOpts error:&checkCompileErr];
					if (!checkLib) {
						std::string msg = std::string("Shader compile failed (") + [carrierRel UTF8String] + "): " +
							(checkCompileErr ? [[checkCompileErr localizedDescription] UTF8String] : "unknown error");
						std::printf(
							"{\"available\":false,\"device\":\"%s\",\"shadersCompiled\":false,\"reason\":\"%s\"}\n",
							jsonEscape(devName).c_str(),
							jsonEscape(msg).c_str()
						);
						return 0;
					}
				}
				std::printf(
					"{\"available\":true,\"device\":\"%s\",\"shadersCompiled\":true,\"verifiedCarriers\":%lu}\n",
					jsonEscape(devName).c_str(),
					static_cast<unsigned long>(carriers.count)
				);
				return 0;
			}
			std::printf("{\"available\":true,\"device\":\"%s\"}\n", jsonEscape(devName).c_str());
			return 0;
		}

		if (!device) {
			std::fprintf(stderr, "Metal device unavailable\n");
			return 2;
		}

		if (width < 64 || width > 3840 || height < 64 || height > 3840 || frames < 1 || frames > 3600) {
			std::fprintf(stderr, "Invalid render dimensions or frame count\n");
			return 3;
		}

		int carrierId = 2;
		std::string carrierFile = "carrier_glass_card.metal";
		if (carrier == "iphone") { carrierId = 0; carrierFile = "carrier_iphone.metal"; }
		else if (carrier == "macbook") { carrierId = 1; carrierFile = "carrier_macbook.metal"; }
		else if (carrier == "glass-card") { carrierId = 2; carrierFile = "carrier_glass_card.metal"; }
		else if (carrier == "ai-chip") { carrierId = 3; carrierFile = "carrier_ai_chip.metal"; }
		else if (carrier == "book-cover") { carrierId = 4; carrierFile = "carrier_book_cover.metal"; }
		else {
			std::fprintf(stderr, "Unsupported carrier: %s\n", carrier.c_str());
			return 4;
		}

		int rigId = 0;
		if (rig == "flip-reveal") rigId = 0;
		else if (rig == "macro-pullback") rigId = 1;
		else if (rig == "orbit-hero") rigId = 2;
		else if (rig == "float-tilt") rigId = 3;
		else if (rig == "push-into-screen") rigId = 4;
		else {
			std::fprintf(stderr, "Unsupported camera rig: %s\n", rig.c_str());
			return 5;
		}

		int matId = 3;
		if (material == "silver-alu") matId = 0;
		else if (material == "space-black") matId = 1;
		else if (material == "natural-titanium") matId = 2;
		else if (material == "frosted-glass") matId = 3;
		else if (material == "matte-cream") matId = 4;

		NSString* baseDir = [NSString stringWithUTF8String:shaderDir.c_str()];
		NSArray<NSString*>* parts = @[
			@"core/common.metal",
			@"core/studio.metal",
			@"core/surface.metal",
			[NSString stringWithFormat:@"carriers/%s", carrierFile.c_str()],
			@"core/optics.metal",
			@"cameras/rig.metal",
			@"core/post.metal",
		];

		NSMutableString* source = [NSMutableString string];
		for (NSString* rel in parts) {
			NSError* err = nil;
			NSString* full = [baseDir stringByAppendingPathComponent:rel];
			NSString* text = readTextFile(full, &err);
			if (!text) {
				std::fprintf(stderr, "Failed reading shader %s: %s\n", [full UTF8String], [[err localizedDescription] UTF8String]);
				return 6;
			}
			[source appendString:text];
			[source appendString:@"\n"];
		}

		NSError* compileErr = nil;
		MTLCompileOptions* opts = [MTLCompileOptions new];
		id<MTLLibrary> lib = [device newLibraryWithSource:source options:opts error:&compileErr];
		if (!lib) {
			std::fprintf(stderr, "Metal shader compile error: %s\n", [[compileErr localizedDescription] UTF8String]);
			return 7;
		}

		if (!probeRaySpec.empty()) {
			struct ProbeRayInput { float origin[4]; float dir[4]; };
			struct ProbeRayOutput { float hitPos[4]; int32_t matId; float faceMask; float dist; float _pad; };
			float vals[6] = { 0, 0, 2, 0, 0, -1 };
			if (std::sscanf(probeRaySpec.c_str(), "%f,%f,%f,%f,%f,%f",
				&vals[0], &vals[1], &vals[2], &vals[3], &vals[4], &vals[5]) != 6) {
				std::fprintf(stderr, "Invalid --probe-ray format (expected ox,oy,oz,dx,dy,dz)\n");
				return 14;
			}
			id<MTLFunction> probeFn = [lib newFunctionWithName:@"probeSurfaceKernel"];
			if (!probeFn) {
				std::fprintf(stderr, "Missing kernel probeSurfaceKernel\n");
				return 15;
			}
			id<MTLComputePipelineState> probePipe = [device newComputePipelineStateWithFunction:probeFn error:&compileErr];
			if (!probePipe) {
				std::fprintf(stderr, "Probe pipeline error: %s\n", [[compileErr localizedDescription] UTF8String]);
				return 16;
			}
			ProbeRayInput inRay{};
			inRay.origin[0] = vals[0]; inRay.origin[1] = vals[1]; inRay.origin[2] = vals[2]; inRay.origin[3] = 1.0f;
			inRay.dir[0] = vals[3]; inRay.dir[1] = vals[4]; inRay.dir[2] = vals[5]; inRay.dir[3] = 0.0f;
			StageUniform pu{};
			pu.w = 1920.0f; pu.h = 1080.0f; pu.tNorm = 0.5f; pu.samples = 8.0f;
			pu.carrierId = carrierId; pu.aspectRatio = aspectRatio > 0.05f ? aspectRatio : 1.6f;
			pu.uvRect[0] = uvRect[0]; pu.uvRect[1] = uvRect[1]; pu.uvRect[2] = uvRect[2]; pu.uvRect[3] = uvRect[3];

			id<MTLBuffer> inBuf = [device newBufferWithBytes:&inRay length:sizeof(inRay) options:MTLResourceStorageModeShared];
			id<MTLBuffer> outBuf = [device newBufferWithLength:sizeof(ProbeRayOutput) options:MTLResourceStorageModeShared];
			id<MTLCommandQueue> pq = [device newCommandQueue];
			id<MTLCommandBuffer> pcmd = [pq commandBuffer];
			id<MTLComputeCommandEncoder> penc = [pcmd computeCommandEncoder];
			[penc setComputePipelineState:probePipe];
			[penc setBuffer:inBuf offset:0 atIndex:0];
			[penc setBuffer:outBuf offset:0 atIndex:1];
			[penc setBytes:&pu length:sizeof(StageUniform) atIndex:2];
			[penc dispatchThreads:MTLSizeMake(1, 1, 1) threadsPerThreadgroup:MTLSizeMake(1, 1, 1)];
			[penc endEncoding];
			[pcmd commit];
			[pcmd waitUntilCompleted];
			auto* out = reinterpret_cast<ProbeRayOutput*>([outBuf contents]);
			std::printf(
				"{\"hit\":%s,\"x\":%.4f,\"y\":%.4f,\"z\":%.4f,\"matId\":%d,\"faceMask\":%.2f,\"dist\":%.4f}\n",
				out->hitPos[3] > 0.5f ? "true" : "false",
				out->hitPos[0], out->hitPos[1], out->hitPos[2],
				out->matId, out->faceMask, out->dist
			);
			return 0;
		}

		id<MTLFunction> fn = [lib newFunctionWithName:@"renderStageKernel"];
		if (!fn) {
			std::fprintf(stderr, "Missing kernel renderStageKernel\n");
			return 8;
		}

		id<MTLComputePipelineState> pipeline = [device newComputePipelineStateWithFunction:fn error:&compileErr];
		if (!pipeline) {
			std::fprintf(stderr, "Pipeline error: %s\n", [[compileErr localizedDescription] UTF8String]);
			return 9;
		}

		id<MTLTexture> surfaceTex = nil;
		bool hasTexture = false;
		if (!texturePath.empty()) {
			surfaceTex = loadPngTexture(device, texturePath, &aspectRatio);
			if (!surfaceTex) {
				std::fprintf(stderr, "Failed to load PNG texture: %s\n", texturePath.c_str());
				return 10;
			}
			hasTexture = true;
		} else {
			surfaceTex = makeDummyTexture(device);
		}

		MTLTextureDescriptor* outDesc = [MTLTextureDescriptor
			texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm
			width:static_cast<NSUInteger>(width)
			height:static_cast<NSUInteger>(height)
			mipmapped:NO];
		outDesc.usage = MTLTextureUsageShaderWrite;
		outDesc.storageMode = MTLStorageModeShared;
		id<MTLTexture> outTex = [device newTextureWithDescriptor:outDesc];
		if (!outTex) {
			std::fprintf(stderr, "Failed to allocate output texture\n");
			return 11;
		}

		id<MTLCommandQueue> queue = [device newCommandQueue];
		std::vector<uint8_t> frameBuf(static_cast<size_t>(width) * static_cast<size_t>(height) * 4);

		StageUniform u{};
		u.w = static_cast<float>(width);
		u.h = static_cast<float>(height);
		u.samples = static_cast<float>(std::max(1, std::min(64, samples)));
		u.grain = grain;
		u.carrierId = carrierId;
		u.cameraRigId = rigId;
		u.materialPreset = matId;
		u.hasTexture = hasTexture ? 1 : 0;
		if (!parseHexColor(bgHex, u.bgColor)) {
			u.bgColor[0] = 0.004f; u.bgColor[1] = 0.005f; u.bgColor[2] = 0.007f; u.bgColor[3] = 1.0f;
		}
		if (!parseHexColor(accentHex, u.accentColor)) {
			u.accentColor[0] = 0.02f; u.accentColor[1] = 0.32f; u.accentColor[2] = 1.0f; u.accentColor[3] = 1.0f;
		}
		u.aspectRatio = aspectRatio > 0.05f ? aspectRatio : 1.6f;
		u.shutterSpan = frames > 1 ? (0.5f / static_cast<float>(frames - 1)) : 0.0f;
		u.uvRect[0] = uvRect[0];
		u.uvRect[1] = uvRect[1];
		u.uvRect[2] = uvRect[2];
		u.uvRect[3] = uvRect[3];

		MTLSize gridSize = MTLSizeMake(static_cast<NSUInteger>(width), static_cast<NSUInteger>(height), 1);
		NSUInteger tw = pipeline.threadExecutionWidth;
		NSUInteger th = std::max<NSUInteger>(1, pipeline.maxTotalThreadsPerThreadgroup / tw);
		MTLSize tgSize = MTLSizeMake(tw, th, 1);

		for (int f = 0; f < frames; f++) {
			u.tNorm = frames > 1 ? static_cast<float>(f) / static_cast<float>(frames - 1) : 0.5f;
			u.phase = static_cast<float>(f);
			u.jitterX = std::fmod(static_cast<float>(f) * 0.6180339f, 1.0f);
			u.jitterY = std::fmod(static_cast<float>(f) * 0.3819660f, 1.0f);

			id<MTLCommandBuffer> cmd = [queue commandBuffer];
			id<MTLComputeCommandEncoder> enc = [cmd computeCommandEncoder];
			[enc setComputePipelineState:pipeline];
			[enc setTexture:outTex atIndex:0];
			[enc setTexture:surfaceTex atIndex:1];
			[enc setBytes:&u length:sizeof(StageUniform) atIndex:0];
			[enc dispatchThreads:gridSize threadsPerThreadgroup:tgSize];
			[enc endEncoding];
			[cmd commit];
			[cmd waitUntilCompleted];

			if (cmd.error) {
				std::fprintf(stderr, "Metal execution error: %s\n", [[cmd.error localizedDescription] UTF8String]);
				return 12;
			}

			[outTex getBytes:frameBuf.data()
				bytesPerRow:static_cast<NSUInteger>(width) * 4
				fromRegion:MTLRegionMake2D(0, 0, static_cast<NSUInteger>(width), static_cast<NSUInteger>(height))
				mipmapLevel:0];

			if (std::fwrite(frameBuf.data(), 1, frameBuf.size(), stdout) != frameBuf.size()) {
				return 13;
			}
			if (f == 0 || f == frames - 1 || (f + 1) % 10 == 0) {
				std::fprintf(stderr, "{\"frame\":%d,\"total\":%d}\n", f + 1, frames);
				std::fflush(stderr);
			}
		}
		std::fflush(stdout);
		return 0;
	}
}
