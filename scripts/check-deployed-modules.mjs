// pnpm keeps the real files under .pnpm and symlinks them into each package.
import { closeSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';

const header = Buffer.alloc(4);
function checkDirectory(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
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

checkDirectory(process.argv[2]);
