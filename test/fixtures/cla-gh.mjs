// Adapter for the subset of gh api used by cla.yml. The signer uses the same
// mock server directly through Octokit.
const [command, ...args] = process.argv.slice(2);
if (command !== "api") throw new Error(`Unexpected gh command: ${command}`);

let endpoint;
let method;
let query;
let slurp = false;
let silent = false;
const fields = {};
while (args.length) {
  const arg = args.shift();
  switch (arg) {
    case "--method":
    case "-X":
      method = args.shift();
      break;
    case "--jq":
      query = args.shift();
      break;
    case "--paginate":
      break;
    case "--slurp":
      slurp = true;
      break;
    case "--silent":
      silent = true;
      break;
    case "-f":
    case "-F": {
      const [key, ...value] = args.shift().split("=");
      fields[key] = value.join("=");
      break;
    }
    default:
      if (arg.startsWith("-") || endpoint) throw new Error(`Unexpected argument: ${arg}`);
      endpoint = arg;
  }
}

const url = new URL(endpoint, process.env.GITHUB_API_URL);
method ??= Object.keys(fields).length ? "POST" : "GET";
if (method === "GET") {
  for (const [key, value] of Object.entries(fields)) url.searchParams.set(key, value);
}
const response = await fetch(url, {
  method,
  body: method === "GET" ? undefined : JSON.stringify(fields),
});
if (!response.ok) throw new Error(`Mock GitHub returned ${response.status}: ${await response.text()}`);
if (!silent) {
  let result = await response.json();
  if (slurp) result = [result];
  for (const key of query?.slice(1).split(".") ?? []) result = result[key];
  console.log(typeof result === "string" ? result : JSON.stringify(result));
}
