import { existsSync } from "node:fs";

export const requestSpeedSupported = existsSync("/app/dist/verify/measure.js");
export const requestSpeedFile = "request-speed.mjs";
export const requestSpeedPath = "/release-status";
export const requestSpeedWhat = "Release status";
export const requestSpeedDetail = "Demo release is published.";
export const requestSpeedBaseDelay = 100;

export const requestSpeedPulls = [
  { number: 57, title: "Speed up the release status request", delay: 15 },
  { number: 58, title: "Make the release status request faster", delay: 220 },
].map((scenario) => ({
  ...scenario,
  body: `The change makes GET \`${requestSpeedPath}\` faster. It still shows **${requestSpeedWhat}** and **${requestSpeedDetail}**`,
  files: { [requestSpeedFile]: requestSpeedSource(scenario.delay) },
}));

export function requestSpeedSource(delay) {
  return `export const delayMs = ${delay};\n`;
}
