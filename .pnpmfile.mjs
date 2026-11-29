// These optional Better Auth integrations pull native build tools into pnpm deploy --prod.
// Throw uses Hono and runs Drizzle Kit and Vitest directly as development tools.
export const hooks = {
  readPackage(pkg) {
    if (pkg.name === 'better-auth') {
      for (const peer of ['drizzle-kit', 'next', 'vitest']) {
        delete pkg.peerDependencies?.[peer];
        delete pkg.peerDependenciesMeta?.[peer];
      }
    }
    return pkg;
  },
};
