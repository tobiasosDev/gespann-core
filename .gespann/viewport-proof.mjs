import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Older workers and runs without a mirror ask the tester to visit each size in turn.
export function requestedScreens(prompt, mirror) {
  const sequential = prompt.match(/^   The team wants the app tested at (?:this screen size|these screen sizes): (.+)\. Run every check /m) ??
    prompt.match(/^The checks were run at (?:this screen size|these screen sizes): (.+)\. Set the browser's viewport to the size a check names /m);
  const together = (prompt.match(/^   The team wants the app tested at these screen sizes: (?<labels>.+)\. Test them all at once, not one after the other\. The mirror at (?<url>\S+) shows .*?First set the browser's viewport to (?<width>\d+)x(?<height>\d+) /m) ??
    prompt.match(/^The checks were run at these screen sizes: (?<labels>.+)\. Set the browser's viewport to (?<width>\d+)x(?<height>\d+) .*? open the mirror at (?<url>\S+): /m))?.groups;
  const labels = together?.labels ?? sequential?.[1];
  const viewports = labels ? labels.split(", ").map((label) => {
    const [, name, width, height] = /^([A-Za-z ]+) (\d+)x(\d+)$/.exec(label);
    return { label, width: Number(width), height: Number(height), slug: name.toLowerCase().replaceAll(" ", "-") };
  }) : [];
  if (!mirror && !together) return { viewports };
  if (!together || !/^http:\/\/127\.0\.0\.1:\d+\/__gespann\/mirror$/.test(mirror) || together.url !== mirror || viewports.length < 2) {
    throw new Error("The tester prompt and prepared copy disagree about the local mirror.");
  }
  return { viewports, canvas: { width: Number(together.width), height: Number(together.height) } };
}

export async function captureMirror(mirror, path, file, canvas, viewports, onDisplay = false, afterShot) {
  const url = new URL(mirror);
  if (path !== "/") url.searchParams.set("path", path);
  // The mirror keeps the non-driving iframes inside closed shadow roots.
  const frames = await capturePage(url.href, file, canvas, `window.gespannMirror.frames.map(({ el }) => ({
    label: el.title,
    width: el.contentWindow.innerWidth,
    height: el.contentWindow.innerHeight,
    heading: el.contentDocument.querySelector('h1')?.textContent,
  }))`, onDisplay, afterShot);
  if (frames.length !== viewports.length || viewports.some(({ label, width, height }, index) => {
    const frame = frames[index];
    return frame.label !== label || frame.width !== width || frame.height !== height;
  })) {
    throw new Error("Chromium's mirror frames did not match the requested screen sizes.");
  }
  return frames.map(({ heading }) => heading);
}

export function captureViewport(url, file, viewport) {
  return capturePage(url, file, viewport, "document.querySelector('h1')?.textContent");
}

async function* devtoolsMessages(stream) {
  let pending = "";
  for await (const chunk of stream.setEncoding("utf8")) {
    const messages = (pending + chunk).split("\0");
    pending = messages.pop();
    for (const message of messages) yield JSON.parse(message);
  }
}

async function capturePage(url, file, { width, height }, expression, onDisplay = false, afterShot) {
  // Kiosk mode hides Chrome's toolbar on Xvfb but does not size its window.
  // Use the real display and let the mirror fit its frames to the visible viewport.
  const window = onDisplay ? displayWindow() : ["--headless"];
  const profile = mkdtempSync(join(tmpdir(), "acceptance-viewport-chrome-"));
  const browser = spawn("chromium", [
    ...window, "--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking",
    "--no-first-run", `--user-data-dir=${profile}`, "--remote-debugging-pipe", "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], timeout: 15_000, killSignal: "SIGKILL" });
  const closed = once(browser, "close");
  const messages = devtoolsMessages(browser.stdio[4]);
  const loaded = new Set();
  let sequence = 0;
  const input = /** @type {import("node:stream").Writable | null} */ (browser.stdio[3]);
  let sessionId;
  async function receive(matches) {
    for (;;) {
      const { value: message, done } = await messages.next();
      if (done) throw new Error("Chromium closed before reporting viewport proof.");
      if (message.method === "Page.lifecycleEvent" && message.params.name === "load") {
        loaded.add(message.params.loaderId);
      }
      if (matches(message)) return message;
    }
  }
  async function send(method, params) {
    const id = ++sequence;
    await new Promise((resolve, reject) => {
      input.write(JSON.stringify({ id, method, params, sessionId }) + "\0", (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    const { result, error } = await receive((message) => message.id === id);
    if (error) throw new Error(`${method}: ${error.message}`);
    return result;
  }
  try {
    if (!input?.writable) throw new Error("Chromium did not open its command pipe.");
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
    await send("Page.enable");
    await send("Page.setLifecycleEventsEnabled", { enabled: true });
    if (!onDisplay) {
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    }
    const { loaderId, errorText } = await send("Page.navigate", { url });
    if (errorText) throw new Error(`Chromium could not load ${url}: ${errorText}`);
    if (!loaded.has(loaderId)) {
      await receive((message) => message.method === "Page.lifecycleEvent" && loaded.has(loaderId));
    }
    const { result, exceptionDetails } = await send("Runtime.evaluate", {
      expression: `({ width: innerWidth, height: innerHeight, value: ${expression} })`,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    if (!onDisplay && (result.value.width !== width || result.value.height !== height)) {
      throw new Error(`Chromium reported ${result.value.width}x${result.value.height}, expected ${width}x${height}.`);
    }
    if (onDisplay) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      execFileSync("gespann", ["shot", file], { timeout: 30000, stdio: "pipe" });
      if (!existsSync(join(dirname(file), "..", "work", "mirror-crops.json"))) throw new Error("Mirror crop metadata was not captured on the display.");
      await afterShot?.(send);
    } else {
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(file, Buffer.from(data, "base64"));
    }
    return result.value.value;
  } finally {
    browser.kill("SIGTERM");
    // The protocol reader stops at the final reply, leaving the pipes unread.
    browser.stdio[3].destroy();
    browser.stdio[4].destroy();
    try {
      await closed;
    } finally {
      rmSync(profile, { force: true, recursive: true });
    }
  }
}

export function displayWindow() {
  const info = execFileSync("xdpyinfo", [], { encoding: "utf8", timeout: 5000 });
  const dimensions = /dimensions:\s+(\d+)x(\d+) pixels/.exec(info);
  if (!dimensions) throw new Error("Could not read the sandbox display dimensions.");
  return ["--kiosk", "--window-position=0,0", `--window-size=${dimensions[1]},${dimensions[2]}`];
}
