/** Whether the tests run against a production build (`./scripts/dev.sh e2e-production`, and CI). */
export const isProductionBuild = process.env.THROW_STACK === 'production';

/**
 * Matches the requests for a part of the app that loads by itself: `source` from the development
 * server, and `<name>-<hash>.js` in a production build. A test that holds or drops one must also
 * check that it was asked for. Otherwise it passes without testing anything once the name changes.
 */
export const codeOf = (source: string, name: string) => {
  const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  return new RegExp(`${literal(source)}(\\?|$)|/assets/${literal(name)}-[\\w-]{8}\\.js$`);
};
