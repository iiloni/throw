// pnpm keeps the real files under .pnpm and symlinks them into each package.
import { closeSync, existsSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';

// Sharp (link preview images, ADR 0020) is the one native dependency. The Dockerfile's deploy
// installs its prebuilt binaries for every CPU the image ships to (`--cpu`), and sharp loads
// the one for the CPU it runs on.
const TARGET_ARCHES = ['x64', 'arm64'];
const PREBUILT = new RegExp(
  `@img[\\\\/](sharp-(?:libvips-)?linux-(?:${TARGET_ARCHES.join('|')}))$`,
);

const header = Buffer.alloc(4);
const prebuilt = new Set();
function checkDirectory(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      const allowed = PREBUILT.exec(path);
      if (allowed) {
        prebuilt.add(allowed[1]);
        continue;
      }
      checkDirectory(path);
    } else if (entry.isFile()) {
      const file = openSync(path, 'r');
      try {
        const length = readSync(file, header, 0, header.length, 0);
        if (
          entry.name.endsWith('.node') ||
          (length === 4 && header.readUInt32BE() === 0x7f454c46)
        ) {
          throw new Error(`Native dependency in cross-platform server deployment: ${path}`);
        }
      } finally {
        closeSync(file);
      }
    }
  }
}

const root = process.argv[2];
checkDirectory(root);

// A tree with sharp but without one target's binaries would fail on that target at runtime.
const store = join(root, '.pnpm');
const hasSharp =
  existsSync(join(root, 'sharp')) ||
  (existsSync(store) && readdirSync(store).some((name) => name.startsWith('sharp@')));
if (hasSharp) {
  const missing = TARGET_ARCHES.flatMap((arch) =>
    [`sharp-linux-${arch}`, `sharp-libvips-linux-${arch}`].filter((name) => !prebuilt.has(name)),
  );
  if (missing.length) {
    throw new Error(`Sharp binaries missing from the deployment: ${missing.join(', ')}`);
  }
}
