export const checkoutModes = {
  matching: "pre-existing",
  basePasses: "pre-existing-base-passes",
  focus: "pre-existing-focus",
};

/** Demo PR #42's heading check asks for a before picture from main (`compare`); main shows its own heading. */
export const beforeAfterMode = "before-after";

export const checkoutExpect = "Checkout shows an order confirmation.";
export const checkoutConfirmed = "Order confirmed";

export async function observeCheckout(url) {
  const response = await fetch(url);
  const page = await response.text();
  if (!response.ok) return { result: "blocked", observed: `The demo checkout returned HTTP ${response.status}.` };
  if (page.includes(`<h1>${checkoutConfirmed}</h1>`)) {
    return { result: "pass", observed: "The demo checkout showed an order confirmation." };
  }
  if (page.includes("<h1>Order could not be placed</h1>")) {
    return { result: "fail", observed: "The demo checkout rejected the order." };
  }
  return { result: "fail", observed: "The demo checkout showed neither a confirmation nor an order rejection." };
}
