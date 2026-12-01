#version 450
// Writes the depth image from RDRAM into the GPU's depth (glr.c's depthUpload). Each pixel, at the scale
// in params.z, takes the value of the depth image pixel it falls in. The source is an R32F texture
// holding depth as 0 to 1, starting at depth image pixel params.xy.
layout(set = 0, binding = 0) uniform highp sampler2D depth;
layout(push_constant) uniform Params {
	ivec4 params;
} p;

void main() {
	// Divided by the scale in floats because Adreno has no integer divide. The pixel's center is at least
	// half a pixel inside its depth image pixel, far more than the float's error.
	gl_FragDepth = texelFetch(depth, ivec2(gl_FragCoord.xy * (1.0 / float(p.params.z))) - p.params.xy, 0).r;
}
