# Example recipe for a static site

This example serves an `index.html` file with Node.js. It has no application dependencies or accounts. You need the [gespann CLI](../../README.md#cli) and Git.

In a Git repository with `main` as its default branch, save [static-site.yml](static-site.yml) as `.gespann/verify.yml`. Create `index.html` at the root:

```html
<!doctype html>
<html lang="en">
  <meta charset="utf-8">
  <title>Shop</title>
  <h1>Shop</h1>
  <button type="button">Add to cart</button>
</html>
```

From the repository root, run `gespann recipe`. It should print a plan with the static server as the environment. Commit the recipe and page to `main`, then create a branch and commit a visible change to `index.html`.

- **Lite.** Follow [local setup](../lite.md#start), then ask your coding agent to verify the branch. Give it the change you expect to see.
- **Pull requests.** Follow [project setup](../self-host.md#first-tested-pr), then open a ready-for-review PR against `main`. Describe the expected change in the PR.

The recipe listens on a free loopback port and records the URL for gespann. After the test, it stops the server. See [recipe reference](../recipe.md) for setup steps, service fakes and secrets.
