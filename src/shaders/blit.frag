#version 450
// glr.c's passes over a whole target (blit.vert's triangle), picked by KIND:
// 0 relayout: lays a 16-bit image out again at another width. Each pixel takes the one at the same
//   address at the old width (params: old width, new width, old scale, new scale), just as writing it
//   back to RDRAM and loading it again would: 5 bits a component, with the alpha (drawn or loaded) kept.
// 1 gamma: applies the VI's gamma to a picture (each channel's square root, as viGamma does it).
// 2 push: copies the RDP's pixels into a target's multisampled color, which a copy can't write. params.x
//   is the source's scale, 1 when it matches the target's.
// 3 mark: sets alpha to 1 in the pixels a coverage-keeping batch covers (with draw.vert; glr.c's
//   markSaved).
layout(constant_id = 0) const int KIND = 0;

layout(set = 0, binding = 0) uniform highp sampler2D source;
layout(push_constant) uniform Params {
	ivec4 params;
} p;

layout(location = 0) out vec4 color;

// Divides the pixel position by a scale in floats, because Adreno has no integer divide. The pixel's
// center is at least half a pixel inside the scaled pixel, far more than the float's error.
ivec2 pixelOver(int scale) { return ivec2(gl_FragCoord.xy * (1.0 / float(scale))); }

void main() {
	if (KIND == 0) {
		ivec2 at = pixelOver(p.params.w);
		int i = at.y * p.params.y + at.x;
		vec4 c = texelFetch(source, ivec2(i % p.params.x, i / p.params.x) * p.params.z + p.params.z / 2, 0);
		vec3 v = floor(floor(c.rgb * 255.0 + 0.5) / 8.0);
		color = vec4((v * 8.0 + floor(v / 4.0)) / 255.0, c.a);
	} else if (KIND == 1) {
		vec3 v = floor(texelFetch(source, ivec2(gl_FragCoord.xy), 0).rgb * 255.0 + 0.5);
		color = vec4(min(floor(sqrt(v * 256.0) + 0.001), 255.0) / 255.0, 1.0);
	} else if (KIND == 2) {
		color = texelFetch(source, pixelOver(p.params.x), 0);
	} else {
		color = vec4(0.0, 0.0, 0.0, 1.0 / 255.0);
	}
}
