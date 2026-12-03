export const cloudSite = "https://gespann-acceptance.atlassian.net";
export const cloudPath = "/fixture/jira-cloud";
export const cloudIssue = "CLOUD-42";
export const cloudEnabled = process.env.ACCEPTANCE_JIRA_CLOUD === "1" && !process.env.JIRA_API_TOKEN;

const email = "acceptance-tester@example.test";
const token = "gespann-jira-cloud-fixture-token";
const authorization = `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;
const issuePath = `/rest/api/2/issue/${cloudIssue}`;
const specTitle = "Demo heading acceptance spec";
const specLink = "/spaces/DEMO/pages/4201/Demo-heading-acceptance-spec";
const restrictedLink = "/wiki/pages/viewpage.action?pageId=4202";
const issueTitle = "Follow the demo heading acceptance spec";
const requirement = "Immediately below the heading, show the sentence “A local page exercised by the gespann worker.”";
const storage = `<h2>Acceptance requirement</h2><ul><li>${requirement}</li></ul>`;
const denied = "You do not have permission to view this Confluence page";

export function cloudResponse(url, headers) {
  const { pathname, searchParams } = url;
  const wikiApi = pathname.startsWith("/wiki/api/v2/");
  if (wikiApi || pathname.startsWith("/rest/api/2/")) {
    const error = (title, status) => Response.json(
      wikiApi ? { errors: [{ status: String(status), title }] } : { errorMessages: [title] },
      { status },
    );
    if (new Headers(headers).get("authorization") !== authorization) return error("Invalid email or API token", 401);
    if (pathname === "/rest/api/2/myself") return Response.json({ displayName: "Acceptance Tester", emailAddress: email });
    if (pathname === "/rest/api/2/serverInfo") return Response.json({ serverTitle: "Acceptance Jira Cloud", deploymentType: "Cloud" });
    if (pathname === issuePath) return Response.json({
      key: cloudIssue,
      fields: { summary: issueTitle, description: `Follow the [Confluence spec|${cloudSite}/wiki${specLink}].`, attachment: [] },
    });
    if (pathname === `${issuePath}/remotelink`) return Response.json([{
      application: { type: "com.atlassian.confluence", name: "Confluence" },
      object: { title: "Restricted project notes", url: cloudSite + restrictedLink },
    }]);
    if (pathname === "/wiki/api/v2/pages/4201") return Response.json({
      id: "4201", status: "current", title: specTitle,
      ...(searchParams.get("body-format") === "storage" ? { body: { storage: { representation: "storage", value: storage } } } : {}),
      _links: { webui: specLink, base: `${cloudSite}/wiki` },
    });
    if (pathname === "/wiki/api/v2/pages/4202") return error(denied, 403);
    return error(wikiApi ? "Page not found" : "Issue does not exist", 404);
  }

  const html = (title, body, status = 200) => new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><main><h1>${title}</h1>${body}</main></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );
  if (pathname === `/browse/${cloudIssue}`) return html(`${cloudIssue}: ${issueTitle}`, `<ul>
    <li><a href="${cloudPath}/wiki${specLink}">${specTitle}</a></li>
    <li><a href="${cloudPath}${restrictedLink}">Restricted project notes</a></li>
    </ul>`);
  if (pathname === `/wiki${specLink}`) return html(specTitle, storage);
  if (pathname === "/wiki/pages/viewpage.action" && searchParams.get("pageId") === "4202") return html("Access forbidden", `<p>${denied}.</p>`, 403);
  return html("Page not found", "", 404);
}
