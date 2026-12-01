#version 450
// The RDP's combiner and blender for a primitive's pixels (glr.c). It does rdp.c's integer math, the
// texture addressing and filter, the level of detail, the dither and the noise. It is built either for
// one key (the combine mode, the modes, the level of detail and a few flags) or for any key.
//
// The key comes in as specialization constants, so a pipeline made for a key only has that key's paths,
// just as a GLSL program written for it would. The GL backend turns them into #defines. With DYNAMIC the
// key comes from push constants instead. That gives one pipeline for every key, which draws while the
// key's own pipeline is built in the background.
//
// There are four builds. The plain one lets the GPU's blend unit blend with the image, as glr.c's modes
// say. FETCH reads the image's pixel where it draws (framebuffer fetch) and blends the way the RDP does.
// Each of those also comes with DEPTH, which writes the fragment's depth (the primitive's depth,
// MODE_PRIM_DEPTH). Pipelines that don't need it leave DEPTH out so the GPU can test depth early.

// The combine mode's high and low words, the modes (glr.c's MODE_*) and the level of detail. In LOD,
// bit 0 means it's worked out, 1 that it picks the tiles, 2 sharpen, 3 detail, bits 4-6 hold the
// primitive's levels and 8-12 the minimum.
layout(constant_id = 0) const uint KEY_HI = 0u;
layout(constant_id = 1) const uint KEY_LO = 0u;
layout(constant_id = 2) const uint MODES = 0u;
layout(constant_id = 3) const uint LOD = 0u;
// 1: the first cycle reads the last COMBINED. Bits 1-2: the alpha dither (3 for none). 8: the alpha
// compare is against noise.
layout(constant_id = 4) const uint FLAGS = 0u;
// 1: DYNAMIC. 2: Shader Accuracy Fast (SIMPLE), which does the combiner and perspective in the GPU's
// floats with no dither. 4: FLE, where the GPU's sampler samples the tiles it can wrap and filter.
// Bits 3-4: the texture filter (0 the RDP's, 1 all four texels, 2 none).
layout(constant_id = 5) const uint VARIANT = 0u;
const bool DYNAMIC = (VARIANT & 1u) != 0u;
const bool SIMPLE = (VARIANT & 2u) != 0u;
const bool FLE = (VARIANT & 4u) != 0u;
const uint TEX_FILTER = (VARIANT >> 3u) & 3u;

// The same block as draw.vert's. It holds the tiles' addressing (uTile, three per tile: shiftS, shiftT,
// sl, tl; sh, th, cmS, cmT; maskS, maskT, bilinear, FLE's sampler) and the images (width, height, fold,
// period).
layout(std140, set = 0, binding = 8) uniform Draw {
	vec4 prim, env, fog, blend, lastCombined;
	vec2 size, k;
	float primLod, primDepth;
	int persp, scale;
	ivec4 tile[24];
	ivec4 image[8];
} u;
// The key for DYNAMIC: the words above, then the flags laid out as in FLAGS (read combined, alpha
// dither, compare noise).
layout(push_constant) uniform Any {
	uvec4 key;
	uvec4 flags;
} any;

layout(set = 0, binding = 0) uniform highp sampler2D uTex0;
layout(set = 0, binding = 1) uniform highp sampler2D uTex1;
layout(set = 0, binding = 2) uniform highp sampler2D uTex2;
layout(set = 0, binding = 3) uniform highp sampler2D uTex3;
layout(set = 0, binding = 4) uniform highp sampler2D uTex4;
layout(set = 0, binding = 5) uniform highp sampler2D uTex5;
layout(set = 0, binding = 6) uniform highp sampler2D uTex6;
layout(set = 0, binding = 7) uniform highp sampler2D uTex7;
#ifdef FETCH
layout(input_attachment_index = 0, set = 0, binding = 10) uniform subpassInput target;
#endif

layout(location = 0) in vec4 vShade;
layout(location = 1) in vec3 vTex;
layout(location = 2) flat in uint vSeq;

layout(location = 0) out vec4 color;

// The key's words (hi, lo, modes, lod) and flags, read from the constants or, with DYNAMIC, the push
// constants.
uint keyWord(int i) {
	if (DYNAMIC) return any.key[i];
	return i == 0 ? KEY_HI : i == 1 ? KEY_LO : i == 2 ? MODES : LOD;
}
bool readsCombined() { return DYNAMIC ? any.flags.x != 0u : (FLAGS & 1u) != 0u; }
uint alphaDither() { return DYNAMIC ? any.flags.y : (FLAGS >> 1u) & 3u; }
bool compareNoise() { return DYNAMIC ? any.flags.z != 0u : (FLAGS & 8u) != 0u; }

vec3 e8(vec3 v) { return floor(v * 255.0 + 0.5); }
float e8(float v) { return floor(v * 255.0 + 0.5); }
// rdp.c's clamp9. The combiner keeps 9 bits, where 0x100-0x17F saturate and 0x180-0x1FF are negative.
vec4 clamp9(vec4 v) { v = mod(v, 512.0); return mix(mix(v, vec4(255.0), step(256.0, v)), vec4(0.0), step(384.0, v)); }
// The first cycle's 9-bit result as the second cycle reads it: rdp.c ext9 for its A, B and D inputs,
// and sign9 for its multiplier.
vec3 x9(vec3 v) { v = floor(v * 255.0 + 0.5); return v - 512.0 * step(384.0, v); }
float x9(float v) { v = floor(v * 255.0 + 0.5); return v - 512.0 * step(384.0, v); }
vec3 s9(vec3 v) { v = floor(v * 255.0 + 0.5); return v - 512.0 * step(256.0, v); }
float s9(float v) { v = floor(v * 255.0 + 0.5); return v - 512.0 * step(256.0, v); }

// Returns a texel and the next one on each axis (the coordinate one whole texel on, as the filter takes
// it) as s0, s1, t0, t1, along with the first texel's fractions. Clamping matches rdp.c: below 0 goes to
// 0, anything else to at most the last texel, whatever that is. Both axes are done at once, with c,
// shift, lo, hi, cm and mask holding a value per axis. Whatever depends only on the tile is the same for
// the whole draw, so the compiler works it out once in the shader's preamble. Per pixel there are only
// selects, shifts and masks, never an integer multiply, which takes three instructions on Adreno.
ivec4 wrapCoords(ivec2 c, ivec2 shift, ivec2 lo, ivec2 hi, ivec2 cm, ivec2 mask, out ivec2 frac) {
	bvec2 down = lessThan(shift, ivec2(11));
	c = (c >> mix(ivec2(0), shift, down)) << mix(16 - shift, ivec2(0), down);
	ivec2 step = ivec2(32) << mix(16 - shift, ivec2(0), down);
	c -= lo << 3;
	ivec4 p = ivec4(c.x, c.x + step.x, c.y, c.y + step.y);
	ivec4 m = mask.xxyy;
	bvec4 has = notEqual(m, ivec4(0)), clampIt = bvec4(uvec4(notEqual(cm.xxyy & 2, ivec4(0))) | uvec4(not(has)));
	p = mix(p, mix(ivec4(0), min(p, ((hi - lo) << 3).xxyy), greaterThanEqual(p, ivec4(0))), clampIt);
	frac = p.xz & 31;
	ivec4 i = p >> 5;
	// Mirror: a set bit m flips the bits below it. Shifting bit m up to the sign and back gives all ones.
	ivec4 mirror = mix(ivec4(0), ivec4(-1), bvec4(uvec4(notEqual(cm.xxyy & 1, ivec4(0))) & uvec4(has)));
	i ^= ((i << (31 - m)) >> 31) & mirror;
	// Mask: keep the bits below m, or all of them if there's no mask.
	return i & mix(ivec4(-1), (ivec4(1) << m) - 1, has);
}
// Rows past the image's period (TMEM wrapping) repeat the rows one period earlier. The remainder is
// done in floats, which can be off by one, and then corrected.
ivec4 rowWrap(ivec4 j, int period) {
	j -= ivec4(vec4(j) / float(period)) * period;
	return j + ivec4(lessThan(j, ivec4(0))) * period - ivec4(greaterThanEqual(j, ivec4(period))) * period;
}

// The RDP's divide (rdp.c texCoords). It normalizes w's top 15 bits, looks up the reciprocal in a
// table, and saturates products that fall outside 16 bits.
const ivec2 rcpTable[64] = ivec2[64](
	ivec2(0x4000, -1008), ivec2(0x3f04, -976), ivec2(0x3e10, -952), ivec2(0x3d22, -920), ivec2(0x3c3c, -892), ivec2(0x3b5d, -872),
	ivec2(0x3a83, -840), ivec2(0x39b1, -820), ivec2(0x38e4, -800), ivec2(0x381c, -776), ivec2(0x375a, -756), ivec2(0x369d, -736),
	ivec2(0x35e5, -716), ivec2(0x3532, -700), ivec2(0x3483, -680), ivec2(0x33d9, -664), ivec2(0x3333, -648), ivec2(0x3291, -628),
	ivec2(0x31f4, -620), ivec2(0x3159, -600), ivec2(0x30c3, -588), ivec2(0x3030, -572), ivec2(0x2fa1, -560), ivec2(0x2f15, -548),
	ivec2(0x2e8c, -536), ivec2(0x2e06, -524), ivec2(0x2d83, -512), ivec2(0x2d03, -500), ivec2(0x2c86, -492), ivec2(0x2c0b, -480),
	ivec2(0x2b93, -468), ivec2(0x2b1e, -460), ivec2(0x2aab, -452), ivec2(0x2a3a, -440), ivec2(0x29cc, -432), ivec2(0x2960, -424),
	ivec2(0x28f6, -416), ivec2(0x288e, -408), ivec2(0x2828, -400), ivec2(0x27c4, -392), ivec2(0x2762, -384), ivec2(0x2702, -376),
	ivec2(0x26a4, -368), ivec2(0x2648, -364), ivec2(0x25ed, -356), ivec2(0x2594, -348), ivec2(0x253d, -344), ivec2(0x24e7, -340),
	ivec2(0x2492, -332), ivec2(0x243f, -324), ivec2(0x23ee, -320), ivec2(0x239e, -316), ivec2(0x234f, -308), ivec2(0x2302, -304),
	ivec2(0x22b6, -296), ivec2(0x226c, -296), ivec2(0x2222, -288), ivec2(0x21da, -284), ivec2(0x2193, -280), ivec2(0x214d, -276),
	ivec2(0x2108, -268), ivec2(0x20c5, -268), ivec2(0x2082, -260), ivec2(0x2041, -260));
int rdpDivide(int st, int w, bool carry, int shift, int rcp) {
	if (carry) return 0x7FFF;
	int prod = int(uint(st) * uint(rcp));
	int mask = ((1 << 30) - 1) & -((1 << 29) >> shift);
	int outside = prod & mask;
	if (outside != mask && outside != 0) {
		int shifted = shift != 14 ? prod >> (13 - shift) : prod;
		return (shifted & (1 << 29)) == 0 ? 0x7FFF : -0x8000;
	}
	return shift != 14 ? prod >> (13 - shift) : int(uint(prod) << 1);
}
ivec2 texCoord() {
	vec3 top = vTex - 0.5 * dFdx(vTex) - 0.5 * dFdy(vTex);
	int s, tt;
	if (u.persp != 0) {
		int w = int(floor(top.z * 32767.0));
		bool carry = w <= 0;
		w &= 0x7FFF;
		// Get the top bit from the float's exponent. 0 has no top bit and gets the largest shift.
		// findMSB would do, but GLSL ES 3.00 and GL 3.30, which gfx's GL backend targets, don't have it.
		int shift = min(14 - ((floatBitsToInt(float(w)) >> 23) - 127), 14);
		int norm = (w << shift) & 0x3FFF;
		ivec2 e = rcpTable[norm >> 8];
		int rcp = ((e.y * (norm & 0xFF)) >> 10) + e.x;
		s = rdpDivide(int(floor(top.x * 32.0 + 0.01)), w, carry, shift, rcp);
		tt = rdpDivide(int(floor(top.y * 32.0 + 0.01)), w, carry, shift, rcp);
	} else {
		s = int(floor(top.x * 32.0 + 0.01)), tt = int(floor(top.y * 32.0 + 0.01));
	}
	return ivec2(clamp(s, -0x10000, 0xFFFF), clamp(tt, -0x10000, 0xFFFF));
}
// Shader Accuracy Fast does the divide in floats. The RDP's divide works out to s * 2^15 / w, where w
// is q * 2^15.
vec2 texCoordFloat() {
	vec3 top = vTex - 0.5 * dFdx(vTex) - 0.5 * dFdy(vTex);
	return top.xy * 32.0 / (u.persp != 0 ? top.z : 1.0);
}
ivec2 texCoordSimple() {
	return ivec2(clamp(floor(texCoordFloat() + 0.01), -65536.0, 65535.0));
}
// Finds where the image keeps the tile's four filter texels (s0 t0, s1 t0, s0 t1, s1 t1). A column past
// the fold moves two rows down per fold, and then rows wrap.
void tileTexels(ivec4 image, ivec2 s, ivec2 tt, out ivec4 x, out ivec4 y) {
	ivec4 ss = s.xyxy, ts = tt.xxyy;
	if (image.z < 0) {
		ivec4 i = (ts * -image.z + ss) & (image.w - 1);
		x = i & 63, y = (ts & 1) * (image.w >> 6) + (i >> 6);
		return;
	}
	if (image.z != 0) {
		ivec4 q = ivec4(vec4(ss) / float(image.z));
		q += ivec4(greaterThanEqual(ss - q * image.z, ivec4(image.z))) - ivec4(lessThan(ss - q * image.z, ivec4(0)));
		ss -= q * image.z;
		ts += 2 * q;
	}
	if (image.w != 0) ts = rowWrap(ts, image.w);
	x = ss, y = ts;
}
// Finds where a tile's four texels around st are, and the fractions between them.
void tileAddress(ivec4 a, ivec4 b, ivec4 c, ivec4 image, ivec2 st, out ivec4 x4, out ivec4 y4, out ivec2 f) {
	ivec4 w = wrapCoords(st, a.xy, a.zw, b.xy, b.zw, c.xy, f);
	tileTexels(image, clamp(w.xy, 0, image.x - 1), clamp(w.zw, 0, image.y - 1), x4, y4);
}
// The RDP's filter over three of the four texels, weighted by the fractions, matching its integer math
// (rdp.c sampleAs). It works on the texels' 8 bits and rounds a result halfway between two values up, so
// it's the same on every GPU. It runs in floats because every value along the way is a whole number
// under 2^24, which floats hold exactly, and floats cost a GPU far less than integer multiplies. Texture
// Filtering Smooth uses all four texels, the way GPUs filter.
vec4 tileFilter(vec4 c0, vec4 c1, vec4 c2, vec4 c3, ivec2 f) {
	if (TEX_FILTER == 1u) return mix(mix(c0, c1, float(f.x) / 32.0), mix(c2, c3, float(f.x) / 32.0), float(f.y) / 32.0);
	bool upper = f.x + f.y >= 32;
	vec4 b = floor((upper ? c3 : c0) * 255.0 + 0.5), t10 = floor(c1 * 255.0 + 0.5), t01 = floor(c2 * 255.0 + 0.5);
	vec2 k = vec2(upper ? 32 - f.yx : f);
	return (floor(((t10 - b) * k.x + (t01 - b) * k.y + 16.0) * (1.0 / 32.0)) + b) / 255.0;
}
vec4 sampleTile(sampler2D t, ivec4 a, ivec4 b, ivec4 c, ivec4 image, ivec2 st) {
	ivec4 x4, y4;
	ivec2 f;
	tileAddress(a, b, c, image, st, x4, y4, f);
	vec4 c0 = texelFetch(t, ivec2(x4.x, y4.x), 0);
	if (c.z == 0 || TEX_FILTER == 2u) return c0;
	return tileFilter(c0, texelFetch(t, ivec2(x4.y, y4.y), 0), texelFetch(t, ivec2(x4.z, y4.z), 0), texelFetch(t, ivec2(x4.w, y4.w), 0), f);
}
// With FLE, a tile the GPU's sampler can wrap and filter (c.w set) is sampled by it at the texel the
// RDP's coordinate falls on, half a texel further on when filtering to match the RDP. Other tiles are
// sampled the RDP's way.
vec4 sampleFast(sampler2D t, ivec4 a, ivec4 b, ivec4 c, ivec4 image, vec2 stf, ivec2 st) {
	if (c.w == 0 || TEX_FILTER == 2u) return sampleTile(t, a, b, c, image, st);
	vec2 scale = vec2(a.x < 11 ? 1.0 / float(1 << a.x) : float(1 << (16 - a.x)), a.y < 11 ? 1.0 / float(1 << a.y) : float(1 << (16 - a.y)));
	vec2 texel = (stf * scale - vec2(a.zw) * 8.0) / 32.0 + (c.z != 0 ? 0.5 : 0.001);
	return texture(t, texel / vec2(image.xy));
}

// rdp.c's noise is a hash of the pixel (at the RDP's resolution), the primitive's number and what the
// noise is for (the combiner's channels 0-2, the dither 4, the alpha dither 5, the alpha compare 6).
// The pixel at the RDP's resolution is the GPU's pixel divided by the scale, done in floats because
// Adreno has no integer divide. The pixel's center, x + 0.5, is at least half a pixel inside the RDP's
// pixel, which is far more than the float error.
ivec2 rdpPixel() { return ivec2(gl_FragCoord.xy * (1.0 / float(u.scale))); }

uint pixelNoise(uint tag) {
	uvec2 p = uvec2(rdpPixel());
	uint h = p.x * 0x9E3779B1u ^ p.y * 0x85EBCA77u ^ vSeq * 0xC2B2AE3Du ^ tag;
	h ^= h >> 15;
	h *= 0x2C1B3C6Du;
	return h ^ (h >> 12);
}
vec3 noise() { return vec3(float((pixelNoise(0u) & 7u) << 6 | 32u) / 255.0); }

vec4 combined, tex0, tex1, shade;
vec3 mem;
float lodFrac;
const int bayer[16] = int[16](0, 4, 1, 5, 4, 0, 5, 1, 3, 7, 2, 6, 7, 3, 6, 2);
const int magic[16] = int[16](0, 6, 1, 7, 4, 2, 5, 3, 3, 5, 2, 4, 7, 1, 6, 0);

// Fetches a level's texel. It branches because the GPU can't pick a sampler by a number worked out per
// pixel.
vec4 levelTexel(int k, ivec2 p) {
	if (k == 0) return texelFetch(uTex0, p, 0);
	if (k == 1) return texelFetch(uTex1, p, 0);
	if (k == 2) return texelFetch(uTex2, p, 0);
	if (k == 3) return texelFetch(uTex3, p, 0);
	if (k == 4) return texelFetch(uTex4, p, 0);
	if (k == 5) return texelFetch(uTex5, p, 0);
	if (k == 6) return texelFetch(uTex6, p, 0);
	return texelFetch(uTex7, p, 0);
}
vec4 sampleLevel(int k, int levels, ivec2 st) {
	k = clamp(k, 0, levels - 1);
	ivec4 c = u.tile[3 * k + 2], x4, y4;
	ivec2 f;
	tileAddress(u.tile[3 * k], u.tile[3 * k + 1], c, u.image[k], st, x4, y4, f);
	vec4 c0 = levelTexel(k, ivec2(x4.x, y4.x));
	if (c.z == 0 || TEX_FILTER == 2u) return c0;
	return tileFilter(c0, levelTexel(k, ivec2(x4.y, y4.y)), levelTexel(k, ivec2(x4.z, y4.z)), levelTexel(k, ivec2(x4.w, y4.w)), f);
}

// The combiner's inputs for A (which is 0), B (1), the multiplier (2) and D (3).
vec3 rgbIn(int which, int sel) {
	if (sel == 0) return combined.rgb;
	if (sel == 1) return tex0.rgb;
	if (sel == 2) return tex1.rgb;
	if (sel == 3) return u.prim.rgb;
	if (sel == 4) return shade.rgb;
	if (sel == 5) return u.env.rgb;
	if (which == 2) {
		if (sel == 7) return vec3(combined.a);
		if (sel == 8) return vec3(tex0.a);
		if (sel == 9) return vec3(tex1.a);
		if (sel == 10) return vec3(u.prim.a);
		if (sel == 11) return vec3(shade.a);
		if (sel == 12) return vec3(u.env.a);
		if (sel == 13) return vec3(lodFrac);
		if (sel == 14) return vec3(u.primLod);
		if (sel == 15) return vec3(u.k.y);
		return vec3(0.0);
	}
	if (which == 0 && sel == 7) return noise();
	// K4 from the color conversion (used for Conker's mouth)
	if (which == 1 && sel == 7) return vec3(u.k.x);
	return (which == 0 || which == 3) && sel == 6 ? vec3(1.0) : vec3(0.0);
}
float alphaIn(int sel, bool multiplier) {
	if (sel == 0) return multiplier ? lodFrac : combined.a;
	if (sel == 1) return tex0.a;
	if (sel == 2) return tex1.a;
	if (sel == 3) return u.prim.a;
	if (sel == 4) return shade.a;
	if (sel == 5) return u.env.a;
	return sel == 6 ? (multiplier ? u.primLod : 1.0) : 0.0;
}
// An input as the combiner's integer: 0-255, with 256 for one. After the first of two cycles, COMBINED
// is read as its 9 bits.
vec3 rgb8(int which, int sel, bool afterFirst) {
	if ((which == 0 || which == 3) && sel == 6) return vec3(256.0);
	vec3 v = rgbIn(which, sel);
	if (afterFirst && (sel == 0 || (which == 2 && sel == 7))) return which == 2 ? s9(v) : x9(v);
	return e8(v);
}
float alpha8(int sel, bool multiplier, bool afterFirst) {
	if (sel == 6 && !multiplier) return 256.0;
	float v = alphaIn(sel, multiplier);
	if (afterFirst && sel == 0 && !multiplier) return x9(v);
	return e8(v);
}
// Runs one combiner cycle in the RDP's integers: ((a - b) * m + d * 256 + 128) / 256 for color and
// alpha, kept in 9 bits and saturated the way the RDP does it. SIMPLE does it in floats clamped to 0-1.
// The first of two cycles leaves its 9 bits as they are, so the second can read them sign-extended.
void cycle(int which, bool first, bool afterFirst) {
	uint hi = keyWord(0), lo = keyWord(1);
	int a = int(which != 0 ? (hi >> 5) & 15u : (hi >> 20) & 15u), m = int(which != 0 ? hi & 31u : (hi >> 15) & 31u);
	int b = int(which != 0 ? (lo >> 24) & 15u : (lo >> 28) & 15u), d = int(which != 0 ? (lo >> 6) & 7u : (lo >> 15) & 7u);
	int aa = int(which != 0 ? (lo >> 21) & 7u : (hi >> 12) & 7u), ab = int(which != 0 ? (lo >> 3) & 7u : (lo >> 12) & 7u);
	int am = int(which != 0 ? (lo >> 18) & 7u : (hi >> 9) & 7u), ad = int(which != 0 ? lo & 7u : (lo >> 9) & 7u);
	if (SIMPLE) {
		combined = clamp(vec4((rgbIn(0, a) - rgbIn(1, b)) * rgbIn(2, m), (alphaIn(aa, false) - alphaIn(ab, false)) * alphaIn(am, true)) +
		                 vec4(rgbIn(3, d), alphaIn(ad, false)), 0.0, 1.0);
		return;
	}
	vec4 t = vec4((rgb8(0, a, afterFirst) - rgb8(1, b, afterFirst)) * rgb8(2, m, afterFirst),
	              (alpha8(aa, false, afterFirst) - alpha8(ab, false, afterFirst)) * alpha8(am, true, afterFirst)) +
	         vec4(rgb8(3, d, afterFirst), alpha8(ad, false, afterFirst)) * 256.0 + 128.0;
	combined = first ? mod(floor(t / 256.0), 512.0) / 255.0 : clamp9(floor(t / 256.0)) / 255.0;
}

// The blender's inputs for a cycle's selections (P | A << 2 | M << 4 | B << 6). P and M pick the pixel,
// memory, the blend color or fog, and without FETCH the pixel stands in for memory. A picks the pixel
// alpha, fog alpha, shade alpha or 0.
vec3 blendColorIn(int sel) { sel &= 3; return sel < 2 ? combined.rgb : sel == 2 ? u.blend.rgb : u.fog.rgb; }
float blendAlphaIn(int sel) { sel &= 3; return sel == 0 ? combined.a : sel == 1 ? u.fog.a : sel == 2 ? shade.a : 0.0; }
vec3 fetchColorIn(int sel) { sel &= 3; return sel == 0 ? combined.rgb : sel == 1 ? mem : sel == 2 ? u.blend.rgb : u.fog.rgb; }
// Works out the blender's factors the way the RDP does, from alpha a scaled by keep. P gets a's top 5
// bits (fa) and M gets B's top 5 bits plus one (fb1), both over 32, with memory alpha taken as 1. If A
// is the pixel's alpha, B is 1 - A and the pixel is opaque, P passes through unchanged (reject).
void blendFactors(int sel, float keep, out float blendA8, out float fa, out float fb1, out float reject, out float blendA, out float blendB) {
	blendA8 = floor(blendAlphaIn(sel >> 2) * keep * 255.0 + 0.5);
	fa = floor(blendA8 / 8.0);
	int b = (sel >> 6) & 3;
	fb1 = b == 0 ? floor((255.0 - blendA8) / 8.0) + 1.0 : b == 3 ? 1.0 : 32.0;
	reject = ((sel >> 2) & 3) == 0 && b == 0 ? (blendA8 >= 255.0 ? 1.0 : 0.0) : 0.0;
	blendA = mix(fa / 32.0, 1.0, reject), blendB = mix(fb1 / 32.0, 0.0, reject);
}
// Writes P * A + M * B into combined.rgb, using the RDP's integers.
void blendFormula(int sel) {
	float blendA8, fa, fb1, reject, blendA, blendB;
	blendFactors(sel, 1.0, blendA8, fa, fb1, reject, blendA, blendB);
	combined.rgb = mix(clamp(floor((e8(blendColorIn(sel)) * fa + e8(blendColorIn(sel >> 4)) * fb1) / 32.0), 0.0, 255.0) / 255.0, blendColorIn(sel), reject);
}
// One cycle of rdp.c blendColor against the image's pixel (mem), in its integers, with 5-bit factors
// and memory alpha taken as full. The last cycle passes P through where the pixel is opaque and the
// factors are the pixel's alpha and 1 - A.
void fetchBlend(int sel, bool last) {
	float a8 = floor(clamp(blendAlphaIn(sel >> 2), 0.0, 1.0) * 255.0 + 0.5), fa = floor(a8 / 8.0);
	int b = (sel >> 6) & 3;
	if (b == 1) fa -= mod(floor(a8 / 8.0), 4.0);
	float fb1 = b == 0 ? floor((255.0 - a8) / 8.0) + 1.0 : b == 3 ? 1.0 : 32.0;
	vec3 o = mod(floor((e8(fetchColorIn(sel)) * fa + e8(fetchColorIn(sel >> 4)) * fb1) / 32.0), 256.0) / 255.0;
	combined.rgb = last && ((sel >> 2) & 3) == 0 && b == 0 && a8 >= 255.0 ? combined.rgb : o;
}
// Returns the dither matrix value for each channel, or three bits of noise for each.
ivec3 ditherMatrix(uint modes) {
	if ((modes & 0x80000000u) != 0u) {
		uint h = pixelNoise(4u);
		return ivec3(uvec3(h, h >> 3, h >> 6) & 7u);
	}
	ivec2 px = rdpPixel();
	int i = (px.y & 3) * 4 + (px.x & 3);
	return ivec3((modes & 64u) != 0u ? bayer[i] : magic[i]);
}
// rdp.c's dither. A channel whose low 3 bits are above the matrix value rounds up. A 16-bit image only
// keeps 5 bits, as the RDP's image would read back.
vec3 dither(vec3 rgb, ivec3 m, bool image16) {
	ivec3 o = ivec3(floor(rgb * 255.0 + 0.5));
	for (int i = 0; i < 3; ++i) if ((o[i] & 7) > m[i]) o[i] = min((o[i] & 0xF8) + 8, 255);
	if (image16) o = (o >> 3) << 3 | o >> 5;
	return vec3(o) / 255.0;
}

void main() {
	uint modes = keyWord(2), lod = keyWord(3);
	int cycleType = int(modes & 3u), first = int((modes >> 8) & 255u), last = int((modes >> 16) & 255u);
	bool ditherOn = (modes & 32u) != 0u && !SIMPLE, image16 = (modes & 128u) != 0u;
	combined = readsCombined() ? u.lastCombined : vec4(0.0);
	shade = (modes & 16u) != 0u ? vShade : vec4(0.0);
	lodFrac = 0.0;
	tex0 = vec4(0.0), tex1 = vec4(0.0);
	if ((modes & 8u) != 0u) {
		vec2 stf = vec2(0.0);
		ivec2 st;
		if (FLE) {
			stf = texCoordFloat();
			st = ivec2(clamp(floor(stf + 0.01), -65536.0, 65535.0));
		} else if (SIMPLE) {
			st = texCoordSimple();
		} else {
			st = texCoord();
		}
		int maxLevel = int(lod >> 4) & 7, minLevel = int(lod >> 8) & 31;
		bool sharpen = (lod & 4u) != 0u, detail = (lod & 8u) != 0u;
		int levels = (lod & 2u) != 0u ? min(maxLevel + (detail ? 2 : 1), 8) : 0;
		if (levels == 0) {
			if (FLE) {
				tex0 = sampleFast(uTex0, u.tile[0], u.tile[1], u.tile[2], u.image[0], stf, st);
				tex1 = cycleType == 1 ? sampleFast(uTex1, u.tile[3], u.tile[4], u.tile[5], u.image[1], stf, st) : tex0;
			} else {
				tex0 = sampleTile(uTex0, u.tile[0], u.tile[1], u.tile[2], u.image[0], st);
				tex1 = cycleType == 1 ? sampleTile(uTex1, u.tile[3], u.tile[4], u.tile[5], u.image[1], st) : tex0;
			}
		}
		if ((lod & 1u) != 0u) {
			// rdp.c levelOfDetail: the texel step to the next pixel and line, the level, the fraction between
			// levels and the tiles to sample.
			vec2 fst = vec2(st);
			int l = int(max(max(abs(dFdx(fst.x)), abs(dFdx(fst.y))), max(abs(dFdy(fst.x)), abs(dFdy(fst.y)))));
			l = l >= 0x4000 ? (l & 0x3FFF) | 0x4000 : l;
			bool magnify = l < 32;
			int level = 0;
			for (int v = (l >> 5) & 0xFF; !magnify && v > 1; v >>= 1) ++level;
			bool distant = (l & 0x4000) != 0 || maxLevel == 0 || (!magnify && ((l & 0x6000) != 0 || level >= maxLevel));
			int near = !sharpen && !detail ? (distant ? 0xFF : 0) : sharpen ? (max(l, minLevel) << 3) | 0x100 : max(l, minLevel) << 3;
			int far = !sharpen && !detail ? (distant ? 0xFF : ((l << 3) >> level) & 0xFF) : ((l << 3) >> level) & 0xFF;
			int frac = (l & 0x4000) != 0 ? 0xFF : magnify ? near : far;
			lodFrac = float((frac & 0x100) != 0 ? (frac & 0x1FF) - 0x200 : frac) / 255.0;
			if (levels != 0) {
				int t1, t2;
				if (detail) {
					int at = distant ? maxLevel : level;
					t1 = at + (magnify ? 0 : 1), t2 = at + (!distant && !magnify ? 2 : 1);
				} else {
					t1 = distant ? maxLevel : level, t2 = distant || (!sharpen && magnify) ? t1 : t1 + 1;
				}
				tex0 = sampleLevel(t1, levels, st);
				tex1 = sampleLevel(t2, levels, st);
			}
		}
	}
	if (cycleType == 2) {
		// Copy mode takes the texel as it is.
		combined = tex0;
	} else {
		if (cycleType == 1) {
			cycle(0, true, false);
			// The second cycle sees the pipelined texels, with texel 1 as texel 0 and texel 0 as texel 1
			// (rdp.c's shadePixel).
			vec4 swapped = tex0;
			tex0 = tex1;
			tex1 = swapped;
		}
		cycle(1, false, cycleType == 1);
	}
	// With coverage times alpha, a pixel with no coverage left is dropped. With alpha as coverage,
	// alpha is full inside the primitive.
	if ((modes & 0x4000000u) != 0u && combined.a < 0.125) discard;
	if ((modes & 0x8000000u) != 0u) combined.a = 1.0;
	// The alpha compare. Copy mode drops texels with no alpha, and the other modes drop pixels below the
	// blend alpha or noise (Mission: Impossible's static).
	if ((modes & 4u) != 0u) {
		if (cycleType == 2 ? combined.a == 0.0 : compareNoise() ? combined.a * 255.0 < float(pixelNoise(6u) & 255u) : combined.a < u.blend.a) discard;
	}
#ifdef DEPTH
	gl_FragDepth = (modes & 0x2000000u) != 0u ? u.primDepth : gl_FragCoord.z;
#endif
#ifdef FETCH
	if (cycleType < 2) {
		// rdp.c shadePixel with the image's pixel. The first of two cycles blends, and the last one blends
		// with force blend (except at full alpha with the pixel's alpha and 1 - A). Then come the dither
		// and the cut to 5 bits.
		vec4 image = subpassLoad(target);
		if (alphaDither() != 3u && !SIMPLE) {
			// rdp.c ditherAt's alpha: noise or the color's matrix value (inverted in mode 1), added to the
			// pixel's alpha and the shade's alpha.
			ivec2 ap = rdpPixel();
			int rgbMode = (modes & 0x80000000u) != 0u ? 2 : (modes & 32u) != 0u ? ((modes & 64u) != 0u ? 1 : 0) : 3;
			int i = (ap.y & 3) * 4 + (ap.x & 3), mv = rgbMode == 1 || rgbMode == 3 ? bayer[i] : magic[i];
			int ad = alphaDither() == 2u ? int(pixelNoise(5u) & 7u) : alphaDither() == 1u ? ~mv & 7 : mv;
			combined.a = min(floor(combined.a * 255.0 + 0.5) + float(ad), 255.0) / 255.0;
			shade.a = min(floor(shade.a * 255.0 + 0.5) + float(ad), 255.0) / 255.0;
		}
		// The blender reads a 16-bit image's pixel as 5 bits per channel, with the low 3 bits clear.
		mem = image16 ? vec3((ivec3(floor(image.rgb * 255.0 + 0.5)) >> 3) << 3) / 255.0 : image.rgb;
		if (cycleType == 1) fetchBlend(first, false);
		if ((modes & (0x1000000u | 0x10000000u | 0x20000000u)) != 0u) fetchBlend(last, true);
		else combined.rgb = fetchColorIn(last);
		color = vec4(combined.rgb, 1.0);
		if (ditherOn) color.rgb = dither(color.rgb, ditherMatrix(modes), image16);
		else if (image16) { ivec3 o = ivec3(floor(color.rgb * 255.0 + 0.5)); o = (o >> 3) << 3 | o >> 5; color.rgb = vec3(o) / 255.0; }
		return;
	}
#endif
	// The first of two cycles always blends, mostly for fog. With memory as its M and 1 - A as B, the
	// image's share carries into the last cycle's blend with it: P * a1 * a2 + memory * (1 - a1 * a2).
	float memoryKeep = 1.0;
	if (cycleType == 1 && ((first >> 4) & 3) == 1 && ((first >> 6) & 3) == 0) {
		memoryKeep = blendAlphaIn(first >> 2);
		combined.rgb = blendColorIn(first);
	} else if (cycleType == 1) {
		blendFormula(first);
	}
	bool dithered = (modes & 0x1000000u) == 0u;
	if (cycleType < 2) {
		// The last cycle. With force blend and memory as M, the GPU blends P with the image, and other
		// inputs are blended here. Without force blend, P passes through.
		float blendA8, fa, fb1, reject, blendA, blendB;
		if ((modes & 0x10000000u) != 0u) {
			blendFormula(last);
			color = vec4(combined.rgb, blendAlphaIn(last >> 2));
		} else if ((modes & 0x20000000u) != 0u) {
			// Memory as P: M * B is done here and the GPU adds the image times A (through the blend
			// constant when A is constant).
			blendFactors(last, 1.0, blendA8, fa, fb1, reject, blendA, blendB);
			color = vec4(blendColorIn(last >> 4) * blendB, (modes & 0x40000000u) != 0u ? 1.0 : blendA);
		} else if ((modes & 0x1000000u) != 0u) {
			// The GPU blends P with the image. P * A is done here, slightly low so rounding goes down as the
			// RDP's does, and the GPU derives B, the destination's factor, from A itself.
			blendFactors(last, memoryKeep, blendA8, fa, fb1, reject, blendA, blendB);
			color = vec4(blendColorIn(last) * blendA - (1.0 - reject) * 0.49 / 255.0, mix(blendA8 / 255.0, 1.0, reject));
			// Where the GPU's blend keeps none of the image (B is zero, or B is 1 - A with A full, so no
			// blend), the shader dithers the color itself.
			int keep = (last >> 6) & 3;
			if (keep == 3) dithered = true;
			if (keep == 0) dithered = reject == 1.0;
		} else {
			color = vec4(blendColorIn(last), blendAlphaIn(last >> 2) * memoryKeep);
		}
	} else {
		color = combined;
	}
	if (ditherOn && dithered) color.rgb = dither(color.rgb, ditherMatrix(modes), image16);
	// Alpha in the image marks the pixels drawn, and blending adds the pixel's.
	if ((modes & 0x1000000u) == 0u && (modes & (0x20000000u | 0x40000000u)) != 0x20000000u) color.a = 1.0;
}
