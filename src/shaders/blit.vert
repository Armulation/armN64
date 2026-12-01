#version 450
// One triangle that covers the whole target, for blit.frag's and depth.frag's passes. Vertex 0 is at the
// top left corner, and vertices 1 and 2 lie past the right and bottom edges.
void main() {
	vec2 p = vec2(float((gl_VertexIndex & 1) << 2), float((gl_VertexIndex & 2) << 1));
	gl_Position = vec4(p - 1.0, 0.0, 1.0);
}
