/** Minimal glob: `**`, `*`, `?`, `{a,b}`. Paths are repo-relative with `/`. */
export function globToRegExp(glob) {
    let re = "";
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === "*") {
            if (glob[i + 1] === "*") {
                const slash = glob[i + 2] === "/";
                re += slash ? "(?:.*/)?" : ".*";
                i += slash ? 2 : 1;
            }
            else {
                re += "[^/]*";
            }
        }
        else if (c === "?") {
            re += "[^/]";
        }
        else if (c === "{") {
            const end = glob.indexOf("}", i);
            if (end < 0) {
                re += "\\{";
                continue;
            }
            re += `(?:${glob
                .slice(i + 1, end)
                .split(",")
                .map((p) => p.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"))
                .join("|")})`;
            i = end;
        }
        else {
            re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
        }
    }
    return new RegExp(`^${re}$`);
}
export function matchesAny(path, globs) {
    return globs.some((g) => globToRegExp(g).test(path));
}
