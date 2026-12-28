import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Browser tests import modules of the app by the path that the development server gives them, to
// drive the running app's own code: `await import('/src/lib/tasks.ts')`. A production build has no
// such paths. With E2E_SOURCE=1 it also gets a small file at each of them, which hands out the module
// that the app itself uses. The app never loads those files: its service worker does not keep them,
// so the app would not work offline as a release does. Only the build for browser tests sets it (docker-compose.e2e.yml and
// e2e-build in ci.yml and e2e.yml), and a release never does.

const e2e = fileURLToPath(new URL('../e2e', import.meta.url));
const PREFIX = 'e2e~';
const DEPENDENCY = '/@id/';

/** The paths that the text of a test imports from the development server. */
export function importedPaths(text: string) {
  const paths = text.matchAll(/\bimport\(\s*(?:\/\*.*?\*\/\s*)?'(\/(?:src|@id)\/[^'?]+)'/gs);
  return [...paths].map((match) => match[1]!);
}

/** Build entries by name, which `e2eEntryFile` turns back into the path. */
export function e2eEntries(paths: Iterable<string>) {
  return Object.fromEntries(
    // A name can't hold a slash.
    [...new Set(paths)]
      .sort()
      .map((path) => [PREFIX + path.slice(1).replaceAll('/', '~'), PREFIX + path]),
  );
}

type Chunk = { type: string; name?: string; imports?: string[]; dynamicImports?: string[] };

/** The app's own files that load one made for the tests, which must be none. */
export const appFilesUsingEntries = (bundle: Record<string, Chunk>) => {
  const isEntry = (file: string) => !!bundle[file]?.name?.startsWith(PREFIX);
  return Object.entries(bundle)
    .filter(([file, { imports = [], dynamicImports = [] }]) =>
      isEntry(file) ? false : [...imports, ...dynamicImports].some(isEntry),
    )
    .map(([file]) => file);
};

/** `web` is the folder of the web app. */
const entries = (web: string) => ({
  name: 'e2e-source',
  resolveId: (id: string) => (id.startsWith(PREFIX) ? `\0${id}` : undefined),
  load(id: string) {
    if (!id.startsWith(`\0${PREFIX}`)) return;
    const path = id.slice(PREFIX.length + 1);
    const module = path.startsWith(DEPENDENCY) ? path.slice(DEPENDENCY.length) : join(web, path);
    return `export * from ${JSON.stringify(module)};`;
  },
  generateBundle(_: unknown, bundle: Record<string, Chunk>) {
    const files = appFilesUsingEntries(bundle);
    if (files.length) throw new Error(`The app loads files made for tests: ${files.join(', ')}`);
  },
});

/** Where the build writes an entry: tests' modules at their own path, all else as usual. */
export const e2eEntryFile = ({ name }: { name: string }) =>
  name.startsWith(PREFIX)
    ? name.slice(PREFIX.length).replaceAll('~', '/')
    : 'assets/[name]-[hash].js';

/** What to add to the web app's `build` options. Nothing, unless this build is for the tests. */
export function e2eSource(enabled: string | undefined, web: string) {
  if (!enabled) return {};
  const tests = readdirSync(e2e).filter((name) => name.endsWith('.ts'));
  const paths = tests.flatMap((name) => importedPaths(readFileSync(join(e2e, name), 'utf8')));
  return {
    rolldownOptions: {
      plugins: [entries(web)],
      // Tests use exports that the app itself may not.
      preserveEntrySignatures: 'strict' as const,
      input: { index: join(web, 'index.html'), ...e2eEntries(paths) },
      output: { entryFileNames: e2eEntryFile },
    },
  };
}
