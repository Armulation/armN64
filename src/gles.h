/* Copyright (c) 2026 Magnominus
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 * Licensed under the GNU General Public License, version 2 or (at your option) any later version: see LICENSE. */
#pragma once

#include <stdbool.h>
#include <stddef.h>

// A GLES 3.1 context without a window, loaded at run time (libEGL through dlopen), for the GPU renderers'
// gfx devices. After glesFrontend it is the frontend's own context instead (libretro's shared hardware
// context). Several can share one thread, and glesUse makes one current before it is used.
struct Gles;

struct Gles* glesCreateContext(char* error, size_t errorSize);
// Looks up one of the context's GL functions by name.
void* glesProc(struct Gles*, const char* name);
void glesUse(struct Gles*);
// Makes current again what was current on this thread before these contexts (a frontend's own), and
// glesResume the context that was current then, for code that doesn't make its own current first.
void glesYield(void);
void glesResume(void);
// From now on, contexts are the frontend's own, current already when they are used (libretro's
// shared hardware context), with GL functions from getProc.
void glesFrontend(void* (*getProc)(const char* name));
void glesDestroy(struct Gles*);
// Sets where compiled programs and pipelines are kept. "" or NULL keeps none.
void glesCacheDir(const char* dir);
const char* glesCacheDirectory(void);
