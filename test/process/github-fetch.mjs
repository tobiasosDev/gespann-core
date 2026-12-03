// Loaded only by the test's real server process, before Github captures fetch.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "https://api.github.com") throw new Error(`Unexpected outbound request to ${url.origin}`);
  return realFetch(new URL(url.pathname + url.search, process.env.TEST_GITHUB_URL), init);
};
