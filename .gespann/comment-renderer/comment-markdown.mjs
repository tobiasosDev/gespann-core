import { marked } from "marked";
import sanitizeHtml from "sanitize-html";

// Keep the GitHub comment markup used by gespann. Fixture users can post comments too.
const policy = {
  allowedTags: [
    "a", "b", "blockquote", "br", "code", "del", "details", "em", "h1", "h2", "h3",
    "h4", "h5", "h6", "hr", "img", "li", "ol", "p", "picture", "pre", "source",
    "strong", "sub", "summary", "sup", "table", "tbody", "td", "th", "thead", "tr", "ul",
  ],
  allowedAttributes: {
    a: ["href", "title"],
    img: ["src", "srcset", "alt", "title", "width", "height", "align"],
    source: ["media", "srcset"],
    ol: ["start"],
    td: ["align", "colspan", "width", "valign"],
    th: ["align", "colspan"],
  },
  selfClosing: [...sanitizeHtml.defaults.selfClosing, "source"],
  allowedSchemes: ["http", "https"],
  allowProtocolRelative: false,
};

export function renderCommentMarkdown(body) {
  return sanitizeHtml(marked.parse(body, { gfm: true }), policy);
}
