import { readFileSync } from 'node:fs';
import { parseRecipe } from '/app/dist/verify/recipe.js';
import { withFixtureKits } from './fixture-setup.mjs';
import { quoteEntries, quoteProxySupported, quoteRecordingDir, quoteUpstream } from './fixture-quote.mjs';

export function fixtureRecipe(kits = []) {
  const base = readFileSync(new URL('./fixture-recipe.yml', import.meta.url), 'utf8');
  const recipe = withFixtureKits(base, kits);
  // The parcel block is then the only stand-in, so a report without any key advice can be checked.
  if (kits.includes("fixture-parcels")) return recipe;
  let access = '\naccess:\n  - name: DEMO_PROVIDER_KEY\n    about: Demo quote provider\n    paths: ["provider-client.mjs"]\n';
  if (quoteProxySupported) {
    for (const { name, about, url, live } of Object.values(quoteEntries)) {
      access += `  - name: ${name}
    about: ${about}
    paths: ["provider-client.mjs"]
    proxy:
      upstream: ${quoteUpstream}
      url: ${url}
      auth: bearer
      recordings: ${quoteRecordingDir}
      live: ${live}
      budget: 2
`;
    }
    return recipe + access;
  }
  try {
    const parsed = parseRecipe(recipe + access);
    return parsed.access?.some((entry) => entry.name === 'DEMO_PROVIDER_KEY') ? recipe + access : recipe;
  } catch {
    return recipe;
  }
}
