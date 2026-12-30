// Stands in for the quick-sync GraphQL clients of the SDK and for their runtime library. Any use throws, so no
// indexer can be asked and no indexer address is in the bundle.
const removed = (name) => () => { throw new Error(`removed at build time: ${name}`); };
module.exports = new Proxy({}, { get: (_target, name) => (name === '__esModule' ? true : removed(String(name))) });
