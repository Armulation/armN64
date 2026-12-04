/* Copyright (c) 2026 Magnominus
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 * Licensed under the GNU General Public License, version 2 or (at your option) any later version: see LICENSE. */
#ifndef ARQULATORS_STICK_H
#define ARQULATORS_STICK_H

// Stick calibration: how far each port's sticks really reach all the way round, learned as they're
// used and kept in a file, so a stick that falls short somewhere (or reaches past a circle, as a
// square one does on the diagonals) is evened out to a full circle once it has been round once.

#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

// The file it's kept in (in the core's system folder), read now; NULL for none.
void stickCalibrationLoad(const char* path);
// Writes what was learned when it changed: at once with now, else at most every few seconds.
void stickCalibrationSave(bool now);
// Forgets everything learned, and the file.
void stickCalibrationReset(void);
// A port's stick (libretro's analog index) as the frontend gives it, x and y from -32768 to 32767:
// learned from, and evened out once it has been round.
void stickCalibrate(unsigned port, unsigned index, int* x, int* y);

#ifdef __cplusplus
}
#endif

#endif
