// Localize provider links rendered by the production React bundle.
function localizeProviderLinks() {
  for (const link of document.querySelectorAll('a[href^="https://github.com/"]')) {
    const url = new URL(link.href);
    link.href = "/fixture/github" + url.pathname + url.search + url.hash;
  }
  for (const link of document.querySelectorAll('a[href^="https://gespann-acceptance.atlassian.net/"]')) {
    const url = new URL(link.href);
    link.href = "/fixture/jira-cloud" + url.pathname + url.search + url.hash;
  }
}

localizeProviderLinks();
new MutationObserver(localizeProviderLinks).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["href"] });
