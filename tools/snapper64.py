#!/usr/bin/env python3
# Copyright (c) 2026 Magnominus
#
# SPDX-License-Identifier: GPL-2.0-or-later
# Licensed under the GNU General Public License, version 2 or (at your option) any later version: see LICENSE.
"""Runs snapper64, HailToDodongo's RDP test ROM (MIT, https://github.com/HailToDodongo/snapper64), in
n64run once for each renderer and prints how many tests in each group pass. Each test draws with the RDP
and checks every bit of the picture's colour and coverage against one taken on a real N64.

  tools/snapper64.py --fetch                       downloads the release ROM into the cache (checks its sha256)
  tools/snapper64.py --n64run build/n64run         runs every configuration (cpu, gl, vk, fetch off, hle, fle)
  tools/snapper64.py --n64run build/n64run cpu gl  runs only those
  tools/snapper64.py --list                        lists the configurations

The ROM isn't in the repository. Give it with --rom or $SNAPPER64_ROM, or use the cache ($XDG_CACHE_HOME
or ~/.cache, then arqN64/snapper64-<version>.z64), which --fetch fills. n64run presses A in the menu (Run
All) and runs the fields. Then this script reads the results from its RDRAM dump (the ROM's own counters,
the same numbers its menu shows) and the names of the failing pictures from its IS-Viewer log.

--json writes every test's result. --baseline compares with such a file and exits with 1 when a test or
picture that passed there fails now, or 2 when a run didn't finish. --keep keeps each run's log and
RDRAM dump.
"""
import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request
import zlib

VERSION = 'v1.0.0'
URL = 'https://github.com/HailToDodongo/snapper64/releases/download/v1.0.0/snapper64.z64'
SHA256 = 'dbe5f63413d362ec00408a2b46ee85add66f474b7ce80d890588330d268eac87'
SIZE = 4571136

# The ROM's test groups (src/tests/*.cpp at v1.0.0), in its menu's order.
GROUPS = [
	'RAM 9th Bit - CPU->CPU', 'RAM 9th Bit - RDP->CPU', 'RDP Color-Combiner 1C', 'RDP Fill Mode Tri (Random)',
	'RDP Fill Mode Tri (Sweep)', 'RDP Rect No-Sync-Env 1C', 'RDP Rect No-Sync-Env 2C', 'RDP Rect No-Sync-Fill',
	'RDP Rect-Tri - Slopes', 'RDP Test-Mode - Span R/W', 'RDP Test-Mode - Span Tri', 'RDP Tri Shape+CVG - Rotation',
	'RDP Undefined Shade 1C',
]

# The configurations, each at lle, hle and fle. The CPU renderer (rdp.c) is exact. The GPU renderer
# (glr.c) runs on GL and on Vulkan at its native scale, with and without framebuffer fetch (blending in
# the shader). The GPU RDP (rdp.c's compute shader, also exact) runs with the VI on it, on GL and Vulkan.
CONFIGS = {}
for accuracy in ('lle', 'hle', 'fle'):
	suffix = '' if accuracy == 'lle' else '-' + accuracy
	base = {} if accuracy == 'lle' else {'N64_ACCURACY': accuracy}
	CONFIGS['cpu' + suffix] = dict(base)
	for name, device in (('gl', '1'), ('vk', 'vk')):
		gpu = dict(base, N64_RDP_GL=device, N64_GL_SCALE='1')
		CONFIGS[name + suffix] = gpu
		CONFIGS[name + '-nofetch' + suffix] = dict(gpu, N64_GL_FETCH='0')
	for name, device in (('rdp-gl', '1'), ('rdp-vk', 'vk')):
		CONFIGS[name + suffix] = dict(base, N64_RDP_GPU=device, N64_VI_GPU=device)

# Controller 1 holds A (Run All) twice. The menu is up by the first press, and by the second the tests
# are running and ignore A.
PRESS_A = '300-306:80000000,600-606:80000000'
FIELDS = 14000  # enough for the CPU renderer to finish, with room to spare


def cachedRom():
	base = os.environ.get('XDG_CACHE_HOME') or os.path.join(os.path.expanduser('~'), '.cache')
	return os.path.join(base, 'arqN64', 'snapper64-%s.z64' % VERSION)


def sha256(path):
	h = hashlib.sha256()
	with open(path, 'rb') as f:
		for chunk in iter(lambda: f.read(1 << 20), b''):
			h.update(chunk)
	return h.hexdigest()


def fetch(path):
	os.makedirs(os.path.dirname(path), exist_ok=True)
	print('fetching %s (%d bytes)' % (URL, SIZE), file=sys.stderr)
	# Try urllib, then curl, for a Python without its CA certificates (python.org's macOS build until
	# they're installed). The sha256 check covers either download.
	try:
		with urllib.request.urlopen(URL, timeout=120) as r:
			data = r.read(SIZE + 1)
	except OSError as e:
		curl = shutil.which('curl')
		if not curl:
			sys.exit('can\'t download (%s): fetch %s yourself and give --rom' % (e, URL))
		done = subprocess.run([curl, '-fsSL', '--max-time', '300', URL], stdout=subprocess.PIPE)
		if done.returncode:
			sys.exit('can\'t download (%s, then curl: exit %d): fetch %s yourself and give --rom' % (e, done.returncode, URL))
		data = done.stdout
	if hashlib.sha256(data).hexdigest() != SHA256:
		sys.exit('the download is not snapper64 %s (sha256 differs); nothing written' % VERSION)
	with tempfile.NamedTemporaryFile(dir=os.path.dirname(path), delete=False) as f:
		f.write(data)
	os.chmod(f.name, 0o644)
	os.replace(f.name, path)


def findN64run(given):
	if given:
		return given
	root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
	for candidate in ('build/n64run', 'b/n64run'):
		if os.access(os.path.join(root, candidate), os.X_OK):
			return os.path.join(root, candidate)
	return shutil.which('n64run')


class Ram:
	"""Reads the ROM's TestGroup objects (libstdc++, 32-bit pointers, big-endian) from the RDRAM dump."""

	def __init__(self, data):
		self.data = data

	def u32(self, a):
		return struct.unpack_from('>I', self.data, a)[0]

	def physical(self, p):
		return p & 0x1FFFFFFF if 0x80000000 <= p < 0xC0000000 and (p & 0x1FFFFFFF) < len(self.data) else None

	def string(self, a):
		# A std::string is its characters' address, its length, then 16 bytes of local buffer.
		p, n = self.physical(self.u32(a)), self.u32(a + 4)
		if p is None or n > 4096 or p + n > len(self.data):
			return None
		return self.data[p:p + n]

	def group(self, name):
		"""Returns the group's counters and every test's name and failed assertions, or None. A group holds
		its name, the name's CRC-32, its tests (a vector), and the passed and run counts. A test holds its
		name, its function, the name's CRC-32 and its failed assertions. The entry size is whichever one makes
		every test's CRC match its name."""
		key = struct.pack('>I', zlib.crc32(name.encode()))
		at = self.data.find(key)
		while at >= 0:
			if at % 4 == 0 and at >= 24 and self.string(at - 24) == name.encode():
				begin, end = self.physical(self.u32(at + 4)), self.physical(self.u32(at + 8))
				if begin is not None and end is not None and end >= begin:
					tests = self.tests(begin, end - begin)
					if tests is not None:
						return {'passed': self.u32(at + 16), 'run': self.u32(at + 20), 'tests': tests}
			at = self.data.find(key, at + 1)
		return None

	def tests(self, begin, span):
		for size in range(32, 128, 4):
			if span % size:
				continue
			tests = []
			for e in range(begin, begin + span, size):
				s = self.string(e)
				if s is None or self.u32(e + size - 8) != zlib.crc32(s):
					break
				tests.append((s.decode('latin-1'), self.u32(e + size - 4)))
			else:
				return tests
		return None


def run(n64run, rom, config, fields, keep):
	env = {k: v for k, v in os.environ.items() if not k.startswith('N64')}
	env.update(CONFIGS[config])
	work = tempfile.mkdtemp(prefix='snapper64-%s-' % config)
	env.update(N64ISVIEWER='1', N64INPUT=PRESS_A, N64RAMDUMP=os.path.join(work, 'ram.bin'))
	t0 = time.time()
	with open(os.path.join(work, 'log.txt'), 'wb') as log:
		code = subprocess.call([n64run, rom, str(fields)], env=env, stdout=log, stderr=subprocess.STDOUT)
	secs = time.time() - t0
	with open(os.path.join(work, 'log.txt'), 'rb') as f:
		text = f.read().decode('latin-1')
	result = {'config': config, 'env': CONFIGS[config], 'fields': fields, 'seconds': round(secs, 1), 'exit': code,
	          'renderer': None, 'complete': False, 'groups': {}, 'failedPictures': []}
	m = re.search(r'^GPU renderer on (.*)$', text, re.M)
	if m:
		result['renderer'] = m.group(1)
	if 'GPU renderer unavailable' in text:
		result['renderer'] = 'unavailable: the CPU renderer drew'
	# The IS-Viewer log has "[Debug] Surface-Test <group>_<test>_<assertion>.test: FAILED!", with the
	# names as CRC-32s.
	result['failedPictures'] = re.findall(r'Surface-Test ([0-9A-F]{8})_([0-9A-F]{8})_([0-9A-F]{2})\.test: FAILED', text)
	missing = re.findall(r'Test file not found: (\S+)', text)
	if missing:
		result['missingReferences'] = missing
	ramPath = os.path.join(work, 'ram.bin')
	if os.path.exists(ramPath):
		with open(ramPath, 'rb') as f:
			ram = Ram(f.read())
		for name in GROUPS:
			g = ram.group(name)
			if g:
				result['groups'][name] = g
		result['complete'] = len(result['groups']) == len(GROUPS) and all(
			g['run'] == len(g['tests']) for g in result['groups'].values())
	if keep:
		os.makedirs(keep, exist_ok=True)
		for name in ('log.txt', 'ram.bin'):
			if os.path.exists(os.path.join(work, name)):
				shutil.move(os.path.join(work, name), os.path.join(keep, '%s-%s' % (config, name)))
	shutil.rmtree(work, ignore_errors=True)
	return result


def failedTests(result):
	return {(group, test) for group, g in result['groups'].items() for test, errors in g['tests'] if errors}


def pictureNames(results):
	"""Maps the failing pictures' CRCs back to group and test names."""
	names = {}
	for r in results:
		for group, g in r['groups'].items():
			gh = '%08X' % zlib.crc32(group.encode())
			names[gh] = group
			for test, _ in g['tests']:
				names[(gh, '%08X' % zlib.crc32(test.encode('latin-1')))] = test
	return names


def table(results):
	width = max(len(g) for g in GROUPS)
	cw = max(max(len(r['config']) for r in results), 9)
	print('%-*s' % (width, 'group') + ''.join(' %*s' % (cw, r['config']) for r in results))
	totals = [[0, 0] for _ in results]
	for name in GROUPS:
		line = '%-*s' % (width, name)
		for i, r in enumerate(results):
			g = r['groups'].get(name)
			if not g:
				cell = '?'
			elif g['run'] != len(g['tests']):
				cell = 'not run'
			else:
				cell = '%d/%d' % (g['passed'], g['run'])
				totals[i][0] += g['passed']
				totals[i][1] += g['run']
			line += ' %*s' % (cw, cell)
		print(line)
	print('%-*s' % (width, 'total') + ''.join(' %*s' % (cw, '%d/%d' % tuple(t)) for t in totals))
	print('%-*s' % (width, 'seconds') + ''.join(' %*s' % (cw, '%.0f' % r['seconds']) for r in results))
	for r in results:
		notes = []
		if not r['complete']:
			notes.append('INCOMPLETE (more fields, or the run failed: exit %d)' % r['exit'])
		if r['renderer']:
			notes.append('GPU renderer on ' + r['renderer'])
		if r.get('missingReferences'):
			notes.append('%d references missing' % len(r['missingReferences']))
		if notes:
			print('  %s: %s' % (r['config'], '; '.join(notes)))


def compare(results, reference):
	ref = next((r for r in results if r['config'] == reference), None)
	if not ref or not ref['complete']:
		return
	refFailed, refPictures = failedTests(ref), set(ref['failedPictures'])
	groupOf = {'%08X' % zlib.crc32(g.encode()): g for g in GROUPS}
	for r in results:
		if r is ref or not r['complete']:
			continue
		failed, pictures = failedTests(r), set(r['failedPictures'])
		worse, better = sorted(failed - refFailed), sorted(refFailed - failed)
		# Compare pictures too, since a test that fails on both may have a picture that fails only here.
		pworse, pbetter = pictures - refPictures, refPictures - pictures
		if not (worse or better or pworse or pbetter):
			print('%s: the same tests and pictures fail as on %s' % (r['config'], reference))
			continue
		print('%s against %s: %d tests fail only here, %d pass only here' % (r['config'], reference, len(worse), len(better)))
		for label, tests in (('fail', worse), ('pass', better)):
			byGroup = {}
			for group, test in tests:
				byGroup.setdefault(group, []).append(test)
			for group, names in byGroup.items():
				shown = ', '.join(names[:3]) + (', ...' if len(names) > 3 else '')
				print('  %s only here: %-30s %4d  (%s)' % (label, group, len(names), shown))
		for label, pics in (('fail', pworse), ('pass', pbetter)):
			byGroup = {}
			for gh, _, n in pics:
				counts = byGroup.setdefault(groupOf.get(gh, gh), {})
				counts[n] = counts.get(n, 0) + 1
			for group in sorted(byGroup):
				counts = byGroup[group]
				print('  pictures %s only here: %-30s %s' % (label, group, ', '.join('%d of #%s' % (counts[k], k) for k in sorted(counts))))


def main():
	p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
	p.add_argument('configs', nargs='*', help='configurations to run (default: all; see --list)')
	p.add_argument('--n64run', help='the n64run binary (default: build/n64run, or n64run on PATH)')
	p.add_argument('--rom', help='snapper64.z64 (default: $SNAPPER64_ROM or the cache)')
	p.add_argument('--fetch', action='store_true',
	               help='download the release ROM into the cache if it is not there (alone: only that, printing its path)')
	p.add_argument('--fields', type=int, default=FIELDS, help='fields to run (default %d)' % FIELDS)
	p.add_argument('--jobs', type=int, default=1, help='runs at once')
	p.add_argument('--reference', default='cpu', help='the configuration the others are compared with (default cpu)')
	p.add_argument('--json', help='write every result here')
	p.add_argument('--baseline', help='a --json file: exit 1 if a test that passed there fails now')
	p.add_argument('--keep', help='keep each run\'s IS-Viewer log and RDRAM dump in this directory')
	p.add_argument('--list', action='store_true', help='list the configurations')
	a = p.parse_args()
	if a.list:
		for name, env in CONFIGS.items():
			print('%-16s %s' % (name, ' '.join('%s=%s' % kv for kv in env.items()) or '(lle, the CPU renderer)'))
		return 0
	given = a.rom or os.environ.get('SNAPPER64_ROM')
	rom = given or cachedRom()
	if not os.path.exists(rom):
		if given or not a.fetch:
			sys.exit('no ROM at %s: give --rom, or --fetch to download %s' % (rom, URL))
		fetch(rom)
	if sha256(rom) != SHA256:
		sys.exit('%s is not snapper64 %s (its sha256 differs); the groups here are that version\'s' % (rom, VERSION))
	n64run = findN64run(a.n64run)
	if a.fetch and not a.configs and not a.n64run:
		print(rom)
		return 0
	if not n64run:
		sys.exit('no n64run: build it (cmake --build build --target n64run) or give --n64run')
	configs = a.configs or list(CONFIGS)
	unknown = [c for c in configs if c not in CONFIGS]
	if unknown:
		sys.exit('unknown configuration %s (see --list)' % ', '.join(unknown))
	with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, a.jobs)) as pool:
		futures = [pool.submit(run, n64run, rom, c, a.fields, a.keep) for c in configs]
		results = []
		for f in futures:
			r = f.result()
			results.append(r)
			print('%s: %s in %.0f s' % (r['config'], 'done' if r['complete'] else 'INCOMPLETE', r['seconds']), file=sys.stderr)
	print()
	table(results)
	print()
	compare(results, a.reference)
	names = pictureNames(results)
	pictures = {r['config']: ['%s / %s / %s' % (names.get(gh, gh), names.get((gh, th), th), n) for gh, th, n in r['failedPictures']]
	            for r in results}
	if a.json:
		out = []
		for r in results:
			r = dict(r)
			r['groups'] = {k: {'passed': g['passed'], 'run': g['run'], 'failed': [t for t, e in g['tests'] if e]}
			               for k, g in r['groups'].items()}
			r['failedPictures'] = pictures[r['config']]
			out.append(r)
		with open(a.json, 'w') as f:
			json.dump({'rom': VERSION, 'sha256': SHA256, 'results': out}, f, indent=1)
	status = 0 if all(r['complete'] for r in results) else 2
	if a.baseline:
		with open(a.baseline) as f:
			base = {r['config']: r for r in json.load(f)['results']}
		for r in results:
			b = base.get(r['config'])
			if not b or not r['complete']:
				continue
			# Compare tests and pictures, since a picture may fail in a test that had already failed.
			before = {(k, t) for k, g in b['groups'].items() for t in g['failed']}
			now = failedTests(r)
			regressed, fixed = sorted(now - before), sorted(before - now)
			newPictures = sorted(set(pictures[r['config']]) - set(b['failedPictures']))
			fixedPictures = set(b['failedPictures']) - set(pictures[r['config']])
			if regressed or newPictures:
				status = 1
				print('%s: %d tests and %d pictures fail that passed in %s, first %s' % (r['config'], len(regressed), len(newPictures),
				      a.baseline, regressed[:2] or newPictures[:2]))
			if fixed or fixedPictures:
				print('%s: %d tests and %d pictures pass that failed in %s' % (r['config'], len(fixed), len(fixedPictures), a.baseline))
	return status


if __name__ == '__main__':
	sys.exit(main())
