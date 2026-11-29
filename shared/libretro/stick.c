/* Copyright (c) 2026 Magnominus
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 * Licensed under the GNU General Public License, version 2 or (at your option) any later version: see LICENSE. */
#include "stick.h"

#include <math.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

enum { PORTS = 8, STICKS = 2, SLICES = 32 };

// Each stick's reach in each slice of the circle, the first centred on the right and the next ones
// towards down (libretro's y grows downwards), 1 for a full circle; 0 until the stick has been there.
static float reach[PORTS][STICKS][SLICES];
static char file[4096];
static bool changed;
static time_t written;

void stickCalibrationLoad(const char* path) {
	memset(reach, 0, sizeof(reach));
	changed = false;
	snprintf(file, sizeof(file), "%s", path ? path : "");
	FILE* const f = file[0] ? fopen(file, "r") : NULL;
	if (!f) {
		return;
	}
	char line[1024];
	while (fgets(line, sizeof(line), f)) {
		unsigned port, stick;
		int used;
		if (sscanf(line, "%u %u%n", &port, &stick, &used) != 2 || port >= PORTS || stick >= STICKS) {
			continue;
		}
		const char* at = line + used;
		for (int i = 0; i < SLICES && sscanf(at, "%f%n", &reach[port][stick][i], &used) == 1; ++i) {
			at += used;
			float* const r = &reach[port][stick][i];
			*r = *r > 0 && *r < 2 ? *r : 0;
		}
	}
	fclose(f);
}

void stickCalibrationSave(bool now) {
	if (!changed || !file[0] || (!now && time(NULL) - written < 5)) {
		return;
	}
	FILE* const f = fopen(file, "w");
	if (!f) {
		return;
	}
	fprintf(f, "# How far each port's sticks reach: port, stick (0 left, 1 right), then each of %d slices of the\n"
	           "# circle from the right towards down, 1 being a full circle and 0 not reached yet.\n", SLICES);
	for (unsigned port = 0; port < PORTS; ++port) {
		for (unsigned stick = 0; stick < STICKS; ++stick) {
			const float* const r = reach[port][stick];
			float any = 0;
			for (int i = 0; i < SLICES; ++i) {
				any += r[i];
			}
			if (any) {
				fprintf(f, "%u %u", port, stick);
				for (int i = 0; i < SLICES; ++i) {
					fprintf(f, " %.4f", r[i]);
				}
				fprintf(f, "\n");
			}
		}
	}
	fclose(f);
	changed = false;
	written = time(NULL);
}

void stickCalibrationReset(void) {
	memset(reach, 0, sizeof(reach));
	changed = false;
	if (file[0]) {
		remove(file);
	}
}

static int axisValue(double v) {
	long const n = lround(v * 32768);
	return n < -32768 ? -32768 : n > 32767 ? 32767 : (int) n;
}

void stickCalibrate(unsigned port, unsigned index, int* x, int* y) {
	if (port >= PORTS || index >= STICKS) {
		return;
	}
	double const dx = *x / 32768.0, dy = *y / 32768.0, r = sqrt(dx * dx + dy * dy);
	if (r < 0.01) {
		return;
	}
	// Where it points, in slices from the right (0 to SLICES), each slice's middle on a whole number.
	double at = atan2(dy, dx) / (atan(1) * 8) * SLICES;
	at = at < 0 ? at + SLICES : at;
	float* const reaches = reach[port][index];
	// Learned in the middle half of a slice, where its reach is: the furthest the stick went there.
	int const slice = (int) lround(at) % SLICES;
	if (fabs(at - lround(at)) < 0.25 && r > 0.5 && r > reaches[slice]) {
		reaches[slice] = (float) r;
		changed = true;
	}
	// Evened out once each eighth of the circle has been reached somewhere.
	for (int eighth = 0; eighth < 8; ++eighth) {
		bool reached = false;
		for (int i = 0; i < SLICES / 8; ++i) {
			reached |= reaches[(eighth * SLICES / 8 + i) % SLICES] > 0;
		}
		if (!reached) {
			return;
		}
	}
	// The reach this way: between the nearest reached slices' middles on either side.
	int before = (int) floor(at), after = before + 1;
	while (!reaches[(before % SLICES + SLICES) % SLICES]) {
		--before;
	}
	while (!reaches[after % SLICES]) {
		++after;
	}
	double const from = reaches[(before % SLICES + SLICES) % SLICES], to = reaches[after % SLICES];
	double scale = 1 / (from + (to - from) * (at - before) / (after - before));
	scale = r * scale > 1 ? 1 / r : scale;
	*x = axisValue(dx * scale);
	*y = axisValue(dy * scale);
}
