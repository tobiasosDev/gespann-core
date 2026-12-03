// Runs before the first paint (index.html loads it without defer), so the page never flashes the wrong
// theme. The choice "light" or "dark" is kept in localStorage under "gespann-theme"; without one the app
// follows the system. web/src/theme.ts changes it later; both must agree on the key and the classes.
(function () {
  var choice = null;
  try {
    choice = localStorage.getItem("gespann-theme");
  } catch (e) {}
  if (choice !== "light" && choice !== "dark") choice = null;
  var dark = choice ? choice === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.classList.toggle("dark", dark);
  if (!choice) return;
  document.documentElement.dataset.theme = choice;
  var metas = document.querySelectorAll('meta[name="theme-color"]');
  // Each meta keeps its own value for its media query in data-system, so "Same as system" can restore it.
  for (var i = 0; i < metas.length; i++) {
    metas[i].setAttribute("data-system", metas[i].getAttribute("content"));
    metas[i].setAttribute("content", dark ? "#121126" : "#eeefe9");
  }
})();
