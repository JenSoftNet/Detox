/**
 * `bundleId` derivation from a built `.app` (spec 009):
 * `bundleId` is optional in the config and derived client-side from
 * `binaryPath`'s Info.plist at `connect` — one call before the v20-ordered
 * uninstall-then-install, never at config-resolution time (that would break
 * `detox build` on an app not yet built) and never baked into the snapshot.
 *
 * Port of Detox 20 `SimulatorDriver.getBundleIdFromBinary`
 * (`src/devices/runtime/drivers/ios/SimulatorDriver.js:72-83`), minus its
 * PlistBuddy: that exists only on macOS, and a client of a remote server
 * may run on Linux. A built app's Info.plist is a binary plist (Xcode's
 * default) or XML (`INFOPLIST_OUTPUT_FORMAT = XML`); both are read in JS.
 * Memoized per binary path, as v20 memoizes it (`:40`).
 * @issue DTX-4033: a failed read is evicted from the cache — this cache is module-scoped where
 * v20's was per-driver-instance, and a transient failure must not poison every later init.
 *
 * The read takes `signal`. A second caller memoized onto the first's
 * in-flight read shares the first caller's signal — acceptable: both are
 * the same init.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { parseBuffer } from 'bplist-parser';

import { DetoxError, DetoxErrorCode } from 'detox/client';

const cache = new Map<string, Promise<string>>();

/** Test seam: a fresh process has an empty cache; units get one too. */
export function clearBundleIdCache(): void {
  cache.clear();
}

export function getBundleIdFromBinary(binaryPath: string, signal?: AbortSignal): Promise<string> {
  const absPath = path.resolve(binaryPath);
  const hit = cache.get(absPath);
  if (hit !== undefined) return hit;
  const pending = readCFBundleIdentifier(absPath, signal);
  cache.set(absPath, pending);
  pending.catch(() => cache.delete(absPath));
  return pending;
}

async function readCFBundleIdentifier(absPath: string, signal?: AbortSignal): Promise<string> {
  const bundleId = await readFile(path.join(absPath, 'Info.plist'), { signal })
    .then(readPlistBundleId)
    .catch(() => '');
  if (bundleId === '') {
    throw new DetoxError(
      // v20's message, kept: the path is the actionable part.
      `field CFBundleIdentifier not found inside Info.plist of app binary at ${absPath}`,
      {
        code: DetoxErrorCode.DETOX_INVALID_ARGUMENT,
        details: { method: 'init', parameter: 'binaryPath' },
      },
    );
  }
  return bundleId;
}

// Tags that open or close a container, and the <key>/<string> leaves, of an XML plist.
const XML_TOKEN = /<(\/?)(dict|array)\s*>|<(dict|array)\s*\/>|<key>([^<]*)<\/key>|<string>([^<]*)<\/string>|<[a-z]+\s*\/>|<(integer|real|date|data)>[^<]*<\/\6>/g;

/**
 * The root dict's CFBundleIdentifier, as PlistBuddy reads it: nested dicts and
 * comments do not count. A bundle id is [A-Za-z0-9.-] only, so no entity decoding.
 */
function readXmlBundleId(xml: string): string {
  let depth = 0;
  let wanted = false;
  for (const m of xml.replace(/<!--[\s\S]*?-->/g, '').matchAll(XML_TOKEN)) {
    const [, close, container, , key, value] = m;
    if (container !== undefined) {
      if (wanted) return '';
      depth += close === '/' ? -1 : 1;
    } else if (depth !== 1) {
      continue;
    } else if (key !== undefined) {
      wanted = key.trim() === 'CFBundleIdentifier';
    } else if (wanted) {
      return value?.trim() ?? '';
    }
  }
  return '';
}

/** CFBundleIdentifier of a binary or XML plist; '' when absent. Exported for the unit test. */
export function readPlistBundleId(plist: Buffer): string {
  if (plist.subarray(0, 8).toString('latin1') === 'bplist00') {
    const [root] = parseBuffer<{ CFBundleIdentifier?: unknown } | null>(plist);
    const value = root?.CFBundleIdentifier;
    return typeof value === 'string' ? value : '';
  }
  return readXmlBundleId(plist.toString('utf8'));
}
