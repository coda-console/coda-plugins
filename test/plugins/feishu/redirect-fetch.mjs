// Loaded into a feishu script under test (`--import`): its requests to https://<host>/<path> go to the test's server at
// FEISHU_TEST_ORIGIN/<host>/<path> instead.
const origin = process.env.FEISHU_TEST_ORIGIN, real = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const { host, pathname, search } = new URL(url);
  return real(`${origin}/${host}${pathname}${search}`, init);
};
