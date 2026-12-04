/* Copyright (c) 2026 Magnominus
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 * Licensed under the GNU General Public License, version 2 or (at your option) any later version: see LICENSE. */
#include "gles.h"

#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// The few EGL names used, so building needs no EGL headers.
typedef void* EGLDisplay;
typedef void* EGLConfig;
typedef void* EGLContext;
typedef void* EGLSurface;
typedef int32_t EGLint;
typedef unsigned EGLBoolean;
typedef unsigned EGLenum;

enum {
	EGL_NONE = 0x3038, EGL_RENDERABLE_TYPE = 0x3040, EGL_SURFACE_TYPE = 0x3033, EGL_PBUFFER_BIT = 0x0001,
	EGL_OPENGL_ES3_BIT = 0x0040, EGL_OPENGL_ES_API = 0x30A0, EGL_CONTEXT_MAJOR_VERSION = 0x3098,
	EGL_CONTEXT_MINOR_VERSION = 0x30FB, EGL_EXTENSIONS = 0x3055, EGL_WIDTH = 0x3057, EGL_HEIGHT = 0x3056,
	EGL_PLATFORM_SURFACELESS_MESA = 0x31DD, EGL_DRAW = 0x3059, EGL_READ = 0x305A,
};

struct Gles {
	void* egl;
	void* gles;
	EGLDisplay display;
	EGLContext context;
	EGLSurface surface;
	// The frontend's context (glesFrontend), current already: nothing to make or switch.
	bool external;

	EGLDisplay (*eglGetDisplay)(void*);
	EGLDisplay (*eglGetPlatformDisplayEXT)(EGLenum, void*, const EGLint*);
	EGLBoolean (*eglInitialize)(EGLDisplay, EGLint*, EGLint*);
	EGLBoolean (*eglTerminate)(EGLDisplay);
	EGLBoolean (*eglBindAPI)(EGLenum);
	EGLBoolean (*eglChooseConfig)(EGLDisplay, const EGLint*, EGLConfig*, EGLint, EGLint*);
	EGLContext (*eglCreateContext)(EGLDisplay, EGLConfig, EGLContext, const EGLint*);
	EGLSurface (*eglCreatePbufferSurface)(EGLDisplay, EGLConfig, const EGLint*);
	EGLBoolean (*eglMakeCurrent)(EGLDisplay, EGLSurface, EGLSurface, EGLContext);
	EGLDisplay (*eglGetCurrentDisplay)(void);
	EGLSurface (*eglGetCurrentSurface)(EGLint);
	EGLContext (*eglGetCurrentContext)(void);
	EGLenum (*eglQueryAPI)(void);
	EGLBoolean (*eglDestroyContext)(EGLDisplay, EGLContext);
	EGLBoolean (*eglDestroySurface)(EGLDisplay, EGLSurface);
	const char* (*eglQueryString)(EGLDisplay, EGLint);
	void* (*eglGetProcAddress)(const char*);
};

// A frontend's GL context (libretro's shared hardware context), current whenever the machine runs:
// contexts made from then on are that one, with its functions.
static void* (*frontendProc)(const char*);

void glesFrontend(void* (*getProc)(const char* name)) {
	frontendProc = getProc;
}

static void* lookup(struct Gles* g, const char* name) {
	if (g->external) {
		return frontendProc(name);
	}
	void* f = g->gles ? dlsym(g->gles, name) : NULL;
	if (!f) {
		f = dlsym(g->egl, name);
	}
	if (!f && g->eglGetProcAddress) {
		f = g->eglGetProcAddress(name);
	}
	return f;
}

#define LOAD(name) (*(void**) &g->name = lookup(g, #name), g->name != NULL)

static bool loadAll(struct Gles* g) {
	bool ok = LOAD(eglGetDisplay) && LOAD(eglInitialize) && LOAD(eglTerminate) && LOAD(eglBindAPI) &&
	          LOAD(eglChooseConfig) && LOAD(eglCreateContext) && LOAD(eglCreatePbufferSurface) && LOAD(eglMakeCurrent) &&
	          LOAD(eglGetCurrentDisplay) && LOAD(eglGetCurrentSurface) && LOAD(eglGetCurrentContext) && LOAD(eglQueryAPI) &&
	          LOAD(eglDestroyContext) && LOAD(eglDestroySurface) && LOAD(eglQueryString);
	(void) LOAD(eglGetPlatformDisplayEXT);
	return ok;
}

// The context current on this thread, and how many contexts share the initialized display (EGL
// keeps one per display, so it is terminated with the last of them).
static _Thread_local struct Gles* current;
static EGLDisplay sharedDisplay;
static int displayUsers;

// What was current on this thread before one of these was made current (a frontend's context, or
// none, and the client API it was bound for: EGL keeps a current context per API), for glesYield to
// put back; and the context glesResume makes current again.
static _Thread_local struct {
	bool saved;
	EGLenum api;
	EGLDisplay display;
	EGLSurface draw, read;
	EGLContext context;
} before;
static _Thread_local struct Gles* yielded;

static void saveBefore(struct Gles* g) {
	if (!current && !before.saved) {
		before.saved = true;
		before.api = g->eglQueryAPI();
		before.display = g->eglGetCurrentDisplay();
		before.draw = g->eglGetCurrentSurface(EGL_DRAW);
		before.read = g->eglGetCurrentSurface(EGL_READ);
		before.context = g->eglGetCurrentContext();
	}
}

static void use(struct Gles* g) {
	if (!g->external && current != g) {
		saveBefore(g);
		g->eglBindAPI(EGL_OPENGL_ES_API);
		g->eglMakeCurrent(g->display, g->surface, g->surface, g->context);
		current = g;
	}
}

void glesYield(void) {
	if (current) {
		current->eglMakeCurrent(current->display, NULL, NULL, NULL);
		if (before.saved) {
			current->eglBindAPI(before.api);
			if (before.context) {
				current->eglMakeCurrent(before.display, before.draw, before.read, before.context);
			}
		}
	}
	before.saved = false;
	yielded = current;
	current = NULL;
}

void glesResume(void) {
	if (yielded) {
		use(yielded);
		yielded = NULL;
	}
}

static void release(struct Gles* g, EGLDisplay display) {
	if (display == sharedDisplay && displayUsers > 0) {
		return;
	}
	g->eglTerminate(display);
}

static bool fail(char* error, size_t size, const char* what) {
	snprintf(error, size, "%s", what);
	return false;
}

// A GLES 3.1 context on the display, current without a window (or with a 1x1 pbuffer).
static bool makeContext(struct Gles* g, EGLDisplay display) {
	g->eglBindAPI(EGL_OPENGL_ES_API);
	const EGLint attributes[] = { EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT, EGL_NONE };
	const EGLint pbufferAttributes[] = { EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT, EGL_SURFACE_TYPE, EGL_PBUFFER_BIT, EGL_NONE };
	const EGLint version[] = { EGL_CONTEXT_MAJOR_VERSION, 3, EGL_CONTEXT_MINOR_VERSION, 1, EGL_NONE };
	EGLConfig config = NULL;
	EGLint count = 0;
	if (!g->eglChooseConfig(display, attributes, &config, 1, &count) || !count) {
		config = NULL;
	}
	EGLContext context = g->eglCreateContext(display, config, NULL, version);
	if (!context) {
		return false;
	}
	if (g->eglMakeCurrent(display, NULL, NULL, context)) {
		g->context = context;
		return true;
	}
	EGLConfig pbufferConfig = NULL;
	const EGLint size[] = { EGL_WIDTH, 1, EGL_HEIGHT, 1, EGL_NONE };
	EGLSurface surface = NULL;
	if (g->eglChooseConfig(display, pbufferAttributes, &pbufferConfig, 1, &count) && count &&
	    (surface = g->eglCreatePbufferSurface(display, pbufferConfig, size)) && g->eglMakeCurrent(display, surface, surface, context)) {
		g->context = context;
		g->surface = surface;
		return true;
	}
	if (surface) {
		g->eglDestroySurface(display, surface);
	}
	g->eglDestroyContext(display, context);
	return false;
}

static bool context(struct Gles* g, char* error, size_t errorSize) {
	if (frontendProc) {
		g->external = true;
		return true;
	}
	g->egl = dlopen("libEGL.so.1", RTLD_NOW | RTLD_LOCAL);
	if (!g->egl) {
		g->egl = dlopen("libEGL.so", RTLD_NOW | RTLD_LOCAL);
	}
	if (!g->egl) {
		return fail(error, errorSize, "no libEGL");
	}
	g->gles = dlopen("libGLESv2.so.2", RTLD_NOW | RTLD_LOCAL);
	*(void**) &g->eglGetProcAddress = dlsym(g->egl, "eglGetProcAddress");
	if (!loadAll(g)) {
		return fail(error, errorSize, "incomplete libEGL");
	}
	saveBefore(g);
	const char* clientExtensions = g->eglQueryString(NULL, EGL_EXTENSIONS);
	bool surfaceless = g->eglGetPlatformDisplayEXT && clientExtensions && strstr(clientExtensions, "EGL_MESA_platform_surfaceless");
	// The surfaceless platform first (no window system needed), then the default display.
	for (int attempt = surfaceless ? 0 : 1; attempt < 2 && !g->context; ++attempt) {
		EGLDisplay display = attempt == 0 ? g->eglGetPlatformDisplayEXT(EGL_PLATFORM_SURFACELESS_MESA, NULL, NULL) : g->eglGetDisplay(NULL);
		if (!display || !g->eglInitialize(display, NULL, NULL)) {
			continue;
		}
		if (makeContext(g, display)) {
			g->display = display;
			sharedDisplay = display;
			++displayUsers;
			current = g;
		} else {
			release(g, display);
		}
	}
	if (!g->context) {
		return fail(error, errorSize, "no GLES 3.1 context");
	}
	return true;
}

// Compiled programs are kept on disk, keyed by their source and the driver, because Mali's compiler is
// slow on every program, every run.
static char cacheDir[4096];

void glesCacheDir(const char* dir) {
	snprintf(cacheDir, sizeof(cacheDir), "%s", dir ? dir : "");
}

const char* glesCacheDirectory(void) {
	return cacheDir;
}

struct Gles* glesCreateContext(char* error, size_t errorSize) {
	struct Gles* g = calloc(1, sizeof(*g));
	if (!g) {
		return NULL;
	}
	if (!context(g, error, errorSize)) {
		glesDestroy(g);
		return NULL;
	}
	return g;
}

void* glesProc(struct Gles* g, const char* name) {
	return lookup(g, name);
}

void glesUse(struct Gles* g) {
	use(g);
}

void glesDestroy(struct Gles* g) {
	if (!g) {
		return;
	}
	if (g->external) {
		free(g);
		return;
	}
	if (g->context) {
		use(g);
		g->eglMakeCurrent(g->display, NULL, NULL, NULL);
		g->eglDestroyContext(g->display, g->context);
		current = NULL;
		if (yielded == g) {
			yielded = NULL;
		}
		--displayUsers;
	}
	if (g->surface) {
		g->eglDestroySurface(g->display, g->surface);
	}
	if (g->display) {
		release(g, g->display);
	}
	if (g->gles) {
		dlclose(g->gles);
	}
	if (g->egl) {
		dlclose(g->egl);
	}
	free(g);
}
