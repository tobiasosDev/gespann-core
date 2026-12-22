//! Every way a credential can reach a sandbox, read from the crate's production code itself.
//!
//! The scan starts at `lib.rs` and `main.rs` and follows their `mod` declarations, as the compiler does,
//! leaving out only what `#[cfg(test)]` or `#[test]` leaves out of the build, wherever it sits in a file. In
//! every production function it records:
//! - where a stored credential is read (`agent_key`, `codex_auth`, `grok_auth`, `fresh_grok_auth`, the
//!   instance endpoint's key), where a short-lived or project secret is fetched (`git_token`, a project's
//!   service keys `access_keys`), and every decryption of a stored secret (`open(<secret>, …)`);
//! - every operation that sends bytes into a sandbox: `write_file`, `exec`, `start`, `start_as`, `shell`,
//!   `deliver`, and where a `Direct` (permission to write a credential) is made.
//!
//! The test compares both against the lists below, in both directions (a site that went away fails as well
//! as a new one). Each entry says why it carries no long-lived tester credential, or how it hands it to
//! `delivery::deliver`. A function that reads a credential must not send anything into a sandbox itself,
//! unless it is listed with the reason. A new write path therefore fails here twice: as a new sink and as a
//! new reader (or a reader that now sends).
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use quote::ToTokens;
use syn::visit::Visit;

/// One thing a production function does: `reads <what>`, `sends <op> <argument>`, `delivers`, `makes Direct`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Site {
    /// `module::path::function` (methods: `module::Type::method`).
    pub at: String,
    pub what: String,
}

fn excluded(attrs: &[syn::Attribute]) -> bool {
    attrs.iter().any(|a| {
        let path = a.path();
        if path.is_ident("test") {
            return true;
        }
        if !path.is_ident("cfg") {
            return false;
        }
        // `#[cfg(test)]` only: `#[cfg(not(test))]` is production code.
        a.parse_args::<syn::Ident>().is_ok_and(|i| i == "test")
    })
}

/// Every token of `tokens`, groups opened, each group also kept whole (for what follows a name).
fn flatten(tokens: proc_macro2::TokenStream) -> Vec<proc_macro2::TokenTree> {
    let mut out = Vec::new();
    for t in tokens {
        if let proc_macro2::TokenTree::Group(g) = &t {
            out.push(t.clone());
            out.extend(flatten(g.stream()));
        } else {
            out.push(t);
        }
    }
    out
}

fn text<T: ToTokens>(t: &T) -> String {
    t.to_token_stream().to_string()
}

/// Methods that send bytes into a sandbox (the `Sandboxes` trait and the shell adapters).
const SINKS: [&str; 5] = ["write_file", "exec", "start", "start_as", "shell"];
/// Methods and functions that read a stored credential or fetch a secret.
const READERS: [&str; 6] = ["agent_key", "codex_auth", "grok_auth", "fresh_grok_auth", "git_token", "access_keys"];

struct Body<'a> {
    at: String,
    /// The function mentions the instance's endpoint (`codex_api`, `CodexApi`): its `.key` is that key.
    endpoint: bool,
    out: &'a mut Vec<Site>,
}

impl Body<'_> {
    fn add(&mut self, what: String) {
        self.out.push(Site { at: self.at.clone(), what });
    }
}

impl<'ast> Visit<'ast> for Body<'_> {
    fn visit_expr_method_call(&mut self, m: &'ast syn::ExprMethodCall) {
        let name = m.method.to_string();
        if READERS.contains(&name.as_str()) {
            self.add(format!("reads {name}"));
        }
        // `Config::open_stored_secret`: `open` with the active or the previous instance key.
        if name == "open_stored_secret" {
            self.add("reads open".into());
        }
        if SINKS.contains(&name.as_str()) {
            // The sandbox id, then what goes in: a path, a command.
            let arg = m.args.iter().nth(1).map(text).unwrap_or_default();
            self.add(format!("sends {name} {arg}"));
        }
        syn::visit::visit_expr_method_call(self, m);
    }

    fn visit_expr_call(&mut self, c: &'ast syn::ExprCall) {
        if let syn::Expr::Path(p) = &*c.func {
            let segs: Vec<String> = p.path.segments.iter().map(|s| s.ident.to_string()).collect();
            let last = segs.last().cloned().unwrap_or_default();
            if READERS.contains(&last.as_str()) {
                self.add(format!("reads {last}"));
            }
            // Every stored secret is sealed: opening one with the session secret is a read.
            if last == "open" && c.args.first().is_some_and(|a| text(a).contains("secret")) {
                self.add("reads open".into());
            }
            if last == "deliver" {
                self.add("delivers".into());
            }
            if SINKS.contains(&last.as_str()) && segs.len() > 1 {
                // `ShellSandboxes::exec(self, …)`: the adapter's own call.
                let arg = c.args.iter().nth(2).map(text).unwrap_or_default();
                self.add(format!("sends {last} {arg}"));
            }
        }
        syn::visit::visit_expr_call(self, c);
    }

    fn visit_expr_field(&mut self, f: &'ast syn::ExprField) {
        if self.endpoint && matches!(&f.member, syn::Member::Named(n) if n == "key") {
            self.add("reads the endpoint key".into());
        }
        syn::visit::visit_expr_field(self, f);
    }

    fn visit_expr_struct(&mut self, s: &'ast syn::ExprStruct) {
        if s.path.segments.last().is_some_and(|l| l.ident == "Direct") {
            self.add("makes Direct".into());
        }
        syn::visit::visit_expr_struct(self, s);
    }

    // A closure or block inside a function is that function's; a nested `fn` or `impl` is its own.
    fn visit_item(&mut self, _: &'ast syn::Item) {}

    /// A macro's tokens (`format!`, `json!`, `tokio::select!`, …) are code too: read as expressions where
    /// they are (`format!("…", a.b())`), otherwise searched token by token, so nothing hides inside one.
    fn visit_macro(&mut self, m: &'ast syn::Macro) {
        use syn::punctuated::Punctuated;
        if let Ok(exprs) = m.parse_body_with(Punctuated::<syn::Expr, syn::Token![,]>::parse_terminated) {
            for e in &exprs {
                self.visit_expr(e);
            }
            return;
        }
        let tokens: Vec<proc_macro2::TokenTree> = flatten(m.tokens.clone());
        for (i, t) in tokens.iter().enumerate() {
            let proc_macro2::TokenTree::Ident(name) = t else { continue };
            let name = name.to_string();
            let dot_before = i > 0 && matches!(&tokens[i - 1], proc_macro2::TokenTree::Punct(p) if p.as_char() == '.');
            let call_after = matches!(tokens.get(i + 1), Some(proc_macro2::TokenTree::Group(g)) if g.delimiter() == proc_macro2::Delimiter::Parenthesis);
            if READERS.contains(&name.as_str()) && call_after {
                self.add(format!("reads {name}"));
            }
            if SINKS.contains(&name.as_str()) && dot_before && call_after {
                self.add(format!("sends {name} (inside a macro)"));
            }
            if name == "deliver" && call_after {
                self.add("delivers".into());
            }
            if name == "open" && call_after && tokens.get(i + 1).is_some_and(|g| g.to_string().contains("secret")) {
                self.add("reads open".into());
            }
            if name == "open_stored_secret" && dot_before && call_after {
                self.add("reads open".into());
            }
            if name == "key" && dot_before && !call_after && self.endpoint {
                self.add("reads the endpoint key".into());
            }
            if name == "Direct" && matches!(tokens.get(i + 1), Some(proc_macro2::TokenTree::Group(g)) if g.delimiter() == proc_macro2::Delimiter::Brace) {
                self.add("makes Direct".into());
            }
        }
    }
}

/// The production code of the crate whose sources `read` returns (`None`: no such file), starting at `roots`.
pub fn scan(read: &dyn Fn(&Path) -> Option<String>, roots: &[&Path]) -> Vec<Site> {
    let mut out = Vec::new();
    for root in roots {
        let source = read(root).unwrap_or_else(|| panic!("{} is missing", root.display()));
        let file = syn::parse_file(&source).unwrap_or_else(|e| panic!("{}: {e}", root.display()));
        let dir = root.parent().expect("a directory").to_path_buf();
        out.push(Site { at: String::new(), what: format!("file {}", root.display()) });
        items(read, &dir, "", &file.items, &mut out);
    }
    out.sort();
    out
}

fn function(at: String, sig: &syn::Signature, block: &syn::Block, out: &mut Vec<Site>) {
    let all = format!("{} {}", text(sig), text(block));
    let endpoint = all.contains("codex_api") || all.contains("CodexApi");
    let mut body = Body { at, endpoint, out };
    body.visit_block(block);
    // Nested functions and impls are code of their own, under this name.
    for stmt in &block.stmts {
        if let syn::Stmt::Item(item) = stmt {
            let mut nested = Vec::new();
            items(&|_| None, Path::new(""), &body.at, std::slice::from_ref(item), &mut nested);
            body.out.extend(nested);
        }
    }
}

fn items(read: &dyn Fn(&Path) -> Option<String>, dir: &Path, module: &str, list: &[syn::Item], out: &mut Vec<Site>) {
    let name = |n: &dyn std::fmt::Display| if module.is_empty() { n.to_string() } else { format!("{module}::{n}") };
    for item in list {
        match item {
            syn::Item::Fn(f) if !excluded(&f.attrs) => function(name(&f.sig.ident), &f.sig, &f.block, out),
            syn::Item::Impl(i) if !excluded(&i.attrs) => {
                let ty = match &*i.self_ty {
                    syn::Type::Path(p) => p.path.segments.last().map(|s| s.ident.to_string()).unwrap_or_default(),
                    other => text(other),
                };
                for it in &i.items {
                    if let syn::ImplItem::Fn(f) = it {
                        if !excluded(&f.attrs) {
                            function(name(&format!("{ty}::{}", f.sig.ident)), &f.sig, &f.block, out);
                        }
                    }
                }
            }
            syn::Item::Trait(t) if !excluded(&t.attrs) => {
                for it in &t.items {
                    if let syn::TraitItem::Fn(f) = it {
                        if let (false, Some(block)) = (excluded(&f.attrs), &f.default) {
                            function(name(&format!("{}::{}", t.ident, f.sig.ident)), &f.sig, block, out);
                        }
                    }
                }
            }
            syn::Item::Mod(m) if !excluded(&m.attrs) => {
                let sub = name(&m.ident);
                if let Some((_, inline)) = &m.content {
                    items(read, &dir.join(m.ident.to_string()), &sub, inline, out);
                    continue;
                }
                let explicit = m.attrs.iter().find(|a| a.path().is_ident("path")).and_then(|a| match &a.meta {
                    syn::Meta::NameValue(nv) => match &nv.value {
                        syn::Expr::Lit(syn::ExprLit { lit: syn::Lit::Str(s), .. }) => Some(dir.join(s.value())),
                        _ => None,
                    },
                    _ => None,
                });
                let candidates: Vec<PathBuf> = match explicit {
                    Some(p) => vec![p],
                    None => vec![dir.join(format!("{}.rs", m.ident)), dir.join(m.ident.to_string()).join("mod.rs")],
                };
                let (path, source) = candidates
                    .iter()
                    .find_map(|p| read(p).map(|s| (p.clone(), s)))
                    .unwrap_or_else(|| panic!("module {sub}: none of {candidates:?} exists"));
                let file = syn::parse_file(&source).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
                out.push(Site { at: String::new(), what: format!("file {}", path.display()) });
                // `foo.rs` keeps its children in `foo/`, `foo/mod.rs` in `foo/`.
                let child_dir = if path.file_name().is_some_and(|f| f == "mod.rs") { path.parent().expect("dir").to_path_buf() } else { dir.join(m.ident.to_string()) };
                items(read, &child_dir, &sub, &file.items, out);
            }
            _ => {}
        }
    }
}

/// The crate this test is built from.
pub fn production() -> Vec<Site> {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    scan(&|p: &Path| std::fs::read_to_string(p).ok(), &[&src.join("lib.rs"), &src.join("main.rs")])
}

/// `(function, what)` pairs as a set, for the comparisons.
pub fn pairs(sites: &[Site], keep: impl Fn(&Site) -> bool) -> BTreeSet<(String, String)> {
    sites.iter().filter(|s| keep(s)).map(|s| (s.at.clone(), s.what.clone())).collect()
}

/// Every function's sites, for messages.
pub fn by_function(sites: &[Site]) -> BTreeMap<String, Vec<String>> {
    let mut m: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for s in sites {
        m.entry(s.at.clone()).or_default().push(s.what.clone());
    }
    m
}

/// Where a credential or secret is read, and why that read puts no long-lived tester credential into a
/// sandbox other than through `deliver`. The review's list of every secret-to-sandbox path is the checklist:
/// docs/self-host.md#tester-model-relay names it for operators.
const READS: &[(&str, &str, &str)] = &[
    // Tester API keys (OpenRouter, Anthropic, GitHub for Copilot, xAI) and the instance's endpoint key: read
    // once for the decision; `decide` keeps a relayed one on the worker (sealed into the grant), otherwise
    // the Direct goes to `deliver` (codex::with_route).
    ("delivery::route", "reads agent_key", "the decision for an agent step's key"),
    ("delivery::route", "reads open", "the decision for an agent step's key"),
    ("delivery::route", "reads the endpoint key", "the decision for the instance endpoint's key"),
    // ChatGPT and xAI sign-ins: the copy for the sandbox is `decide`d and written by `deliver`.
    ("codex::step_sign_in", "reads codex_auth", "renews a ChatGPT sign-in on the worker and returns its access-only copy to with_codex_signin, written only by deliver"),
    ("codex::step_sign_in", "reads open", "renews a ChatGPT sign-in on the worker and returns its access-only copy to with_codex_signin, written only by deliver"),
    ("agent_auth::with_grok_auth", "reads fresh_grok_auth", "an xAI sign-in, written only by deliver"),
    ("agent_auth::fresh_grok_auth", "reads grok_auth", "refreshes an xAI sign-in on the worker and returns it to with_grok_auth"),
    ("agent_auth::fresh_grok_auth", "reads open", "refreshes an xAI sign-in on the worker and returns it to with_grok_auth"),
    // Only whether the endpoint has a key, or the key hidden.
    ("codex::check_fork_endpoint", "reads the endpoint key", "whether a key exists: fork runs refuse a shared key"),
    ("jobs::boxes::provider_flags", "reads the endpoint key", "whether a key exists: Codex then reads it from env.sh, written by deliver"),
    ("model_relay::start", "reads the endpoint key", "whether a key exists: the worker checks it reaches the endpoint"),
    ("worker::published", "reads the endpoint key", "whether a key exists, for Settings"),
    ("config::CodexApi::fmt", "reads the endpoint key", "Debug output, which shows … instead of the key"),
    ("journal::Journal::with_output", "reads open", "the job's output filter (the values run text redacts), kept on the worker"),
    ("run", "reads open", "the instance key check at startup (a fixed text, no credential)"),
    ("config::Config::open_stored_secret", "reads open", "opens a stored secret with the active or previous instance key for its caller, whose own read is listed"),
    // The relay's own reads, on the worker.
    ("model_relay::forward", "reads open", "the relay calls the provider with the key from the worker"),
    ("model_relay::resume", "reads open", "the step's own run token (short-lived, bound to the step)"),
    // Not tester credentials.
    ("jobs::boxes::git", "reads git_token", "a read-only GitHub checkout token for one command, revoked after it (expires within an hour)"),
    ("jobs::run::key_plan", "reads access_keys", "whether the project has stored keys, for the run's key decision; nothing goes into a sandbox"),
    ("jobs::run::key_preflight", "reads access_keys", "whether the project has stored keys, for the run's key decision; nothing goes into a sandbox"),
    ("jobs::run::attempt_tester", "reads access_keys", "the project's own service keys for prepare (docs/access.md); never on fork runs"),
    ("jobs::run::attempt_tester", "reads open", "the project's own service keys for prepare (docs/access.md); never on fork runs"),
];

/// Every file written into a sandbox, and what it holds.
const WRITES: &[(&str, &str, &str)] = &[
    ("delivery::deliver", "sends write_file & file", "the one write of a key file, a sign-in, or env.sh with the endpoint key or the step's relay token"),
    ("delivery::remove_endpoint_key", "sends write_file & file", "env.sh without the endpoint key or relay token"),
    ("jobs::boxes::bundled_install", "sends write_file & archive", "the runner bundled with the worker (its sources and dependency lock)"),
    ("jobs::boxes::ensure_sandbox", "sends write_file & marker", "the job's random sandbox generation marker"),
    ("jobs::boxes::fetch_bundle", "sends write_file & dest", "a lite project's Git bundle"),
    ("jobs::boxes::host_blocks", "sends write_file & dest", "the building blocks the server's module adds (docs/kits.md), the same for every project"),
    ("jobs::boxes::sync_recipe", "sends write_file & format ! (\"{tgz}.b64\")", "the recipe archive"),
    ("jobs::boxes::write_prompt", "sends write_file & input_file", "an agent step's prompt input"),
    ("jobs::run::attempt", "sends write_file & format ! (\"{dir}/work/progress-observed.json\")", "the tester's observed plan"),
    ("jobs::run::attempt_tester", "sends write_file & file", "the screen size"),
    ("jobs::run::attempt_tester", "sends write_file & format ! (\"{dir}/work/issues.json\")", "the PR's referenced issues"),
    ("jobs::run::attempt_tester", "sends write_file & format ! (\"{dir}/work/issues.md\")", "the PR's referenced issues"),
    ("jobs::run::attempt_tester", "sends write_file & format ! (\"{dir}/work/pr.md\")", "the PR text"),
    ("jobs::run::attempt_tester", "sends write_file & format ! (\"{dir}/work/references.json\")", "the PR's reference files"),
    ("jobs::run::attempt_tester", "sends write_file & format ! (\"{dir}/work/references/{}\" , r . file)", "the PR's reference files"),
    ("jobs::run::attempt_tester", "sends write_file keys_file", "the project's own service keys (see READS), never on forks"),
    ("jobs::run::carry_settled", "sends write_file & format ! (\"{dir}/work/settled.json\")", "the first test's settled verdict"),
    ("jobs::run::keep_first", "sends write_file & format ! (\"{to}/verdict.json\")", "a combined verdict"),
    ("jobs::run::publish_merged", "sends write_file & format ! (\"{to}/verdict.json\")", "a combined verdict"),
    ("jobs::run::make_videos", "sends write_file & intro", "the replay's title card"),
    ("jobs::run::make_videos", "sends write_file & outro", "the replay's end card"),
    // The adapters: the transport every write above goes through (stdin for Docker and SSH, PUT for remote).
    ("sandbox::docker::Docker::write_file", "sends write_file path", "the Docker adapter's transport"),
    ("sandbox::ssh::Ssh::write_file", "sends write_file path", "the SSH adapter's transport"),
];

/// The only callers of `deliver`: first delivery, takeover, retry and the relay token (`with_key`,
/// `with_api_key`), a ChatGPT sign-in also on a step's rewrite after a takeover, an xAI sign-in.
const DELIVERS: [&str; 4] = ["agent_auth::with_grok_auth", "codex::with_api_key", "codex::with_codex_signin", "codex::with_key"];

/// What a function that reads a credential may send into a sandbox itself, beyond `deliver`.
const READ_AND_SEND: &[(&str, &str, &str)] = &[
    ("agent_auth::with_grok_auth", "sends exec & format ! (\"rm -f {}\" , q (& file))", "removes the sign-in again"),
    ("jobs::boxes::git", "sends exec & script", "the checkout token in Git's environment for one command (see READS)"),
    ("jobs::run::attempt_tester", "sends exec & format ! (\"rm -f {}\" , q (& file))", "no secret"),
    ("jobs::run::attempt_tester", "sends exec & format ! (\"rm -f {}\" , q (keys_file))", "no secret"),
    ("jobs::run::attempt_tester", "sends exec & format ! (\"rm -rf {dir} && mkdir -p {dir}/work {dir}/out\")", "no secret"),
    ("jobs::run::attempt_tester", "sends exec & format ! (\"rm -f {}\" , q (& transcript))", "no secret: clears the tester's transcript"),
    ("run", "sends start ", "model_relay::start, the worker's own relay listener, not a sandbox"),
    ("jobs::run::attempt_tester", "sends exec & format ! (\"rm -f {path} && (umask 077 && set -C && : > {path})\")", "no secret"),
    // The tester's files (see WRITES); the project keys are the one secret among them.
    ("jobs::run::attempt_tester", "sends write_file keys_file", "the project's own service keys, never on forks"),
    ("jobs::run::attempt_tester", "sends write_file & file", "the screen size"),
    ("jobs::run::attempt_tester", "sends write_file & format ! (\"{dir}/work/issues.json\")", "no secret"),
    ("jobs::run::attempt_tester", "sends write_file & format ! (\"{dir}/work/issues.md\")", "no secret"),
    ("jobs::run::attempt_tester", "sends write_file & format ! (\"{dir}/work/pr.md\")", "no secret"),
    ("jobs::run::attempt_tester", "sends write_file & format ! (\"{dir}/work/references.json\")", "no secret"),
    ("jobs::run::attempt_tester", "sends write_file & format ! (\"{dir}/work/references/{}\" , r . file)", "no secret"),
];

fn listed(list: &[(&str, &str, &str)]) -> BTreeSet<(String, String)> {
    list.iter().map(|(a, w, _)| (a.to_string(), w.to_string())).collect()
}

/// `(function, what)`.
type Pair = (String, String);

/// Sites that differ from the list: (missing, unexpected).
fn differ(found: BTreeSet<Pair>, expected: BTreeSet<Pair>) -> (Vec<Pair>, Vec<Pair>) {
    (expected.difference(&found).cloned().collect(), found.difference(&expected).cloned().collect())
}

/// The checks on a crate's sites; Err says what differs.
pub fn check(sites: &[Site]) -> Result<(), String> {
    let mut problems = Vec::new();
    let (missing, extra) = differ(pairs(sites, |s| s.what.starts_with("reads ")), listed(READS));
    if !missing.is_empty() || !extra.is_empty() {
        problems.push(format!("credential reads differ from the list: gone {missing:#?}, new {extra:#?}"));
    }
    let (missing, extra) = differ(pairs(sites, |s| s.what.starts_with("sends write_file ")), listed(WRITES));
    if !missing.is_empty() || !extra.is_empty() {
        problems.push(format!("sandbox writes differ from the list: gone {missing:#?}, new {extra:#?}"));
    }
    let delivers: BTreeSet<(String, String)> = DELIVERS.iter().map(|a| (a.to_string(), "delivers".to_string())).collect();
    let (missing, extra) = differ(pairs(sites, |s| s.what == "delivers"), delivers);
    if !missing.is_empty() || !extra.is_empty() {
        problems.push(format!("callers of deliver differ from the list: gone {missing:#?}, new {extra:#?}"));
    }
    let makers: Vec<&String> = sites.iter().filter(|s| s.what == "makes Direct").map(|s| &s.at).collect();
    if makers != ["delivery::decide"] {
        problems.push(format!("a Direct is made outside delivery::decide: {makers:?}"));
    }
    let readers: BTreeSet<&String> = sites.iter().filter(|s| s.what.starts_with("reads ")).map(|s| &s.at).collect();
    let (missing, extra) = differ(pairs(sites, |s| readers.contains(&s.at) && s.what.starts_with("sends ")), listed(READ_AND_SEND));
    if !missing.is_empty() || !extra.is_empty() {
        problems.push(format!("functions that read a credential and send into a sandbox differ from the list: gone {missing:#?}, new {extra:#?}"));
    }
    if problems.is_empty() {
        Ok(())
    } else {
        Err(format!("{}\nevery site of those functions: {:#?}", problems.join("\n"), by_function(sites)))
    }
}

#[test]
fn every_credential_write_goes_through_deliver() {
    let sites = production();
    // The scan read every source file of the crate but the test files, the sandbox adapters included.
    // Test-only modules whose name does not end in `tests.rs`, each declared under `#[cfg(test)]`:
    const TEST_ONLY: [&str; 1] = ["sandbox/remote/hosted_contract.rs"];
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    fn walk(dir: &Path, out: &mut BTreeSet<String>) {
        for e in std::fs::read_dir(dir).expect("src").flatten() {
            let p = e.path();
            if p.is_dir() {
                walk(&p, out);
            } else if p.extension().is_some_and(|x| x == "rs") && !p.to_string_lossy().ends_with("tests.rs") && !TEST_ONLY.iter().any(|t| p.ends_with(t)) {
                out.insert(format!("file {}", p.display()));
            }
        }
    }
    let mut sources = BTreeSet::new();
    walk(&src, &mut sources);
    let read: BTreeSet<String> = sites.iter().filter(|s| s.what.starts_with("file ")).map(|s| s.what.clone()).collect();
    assert_eq!(read, sources, "the scan reads exactly the crate's production files");
    if let Err(e) = check(&sites) {
        panic!("{e}");
    }
}

/// The scan on a small crate: production code after a `#[cfg(test)]` item in the middle of a file, in a
/// module of its own, in a nested function and in a trait default all count; test code does not.
#[test]
fn the_scan_finds_a_second_write_path_wherever_it_sits() {
    let files: BTreeMap<PathBuf, &str> = [
        (PathBuf::from("/c/src/lib.rs"), "pub mod jobs;\n#[cfg(test)]\nmod tests { fn t(sb: S) { sb.write_file(id, \"t\", b\"\"); } }\n"),
        (PathBuf::from("/c/src/main.rs"), "fn main() {}\n"),
        (PathBuf::from("/c/src/jobs/mod.rs"), "mod boxes;\n#[cfg(not(test))]\nmod live;\n"),
        (
            PathBuf::from("/c/src/jobs/boxes.rs"),
            "fn before() {}\n#[cfg(test)]\nfn helper() {}\nasync fn after(db: Db, sb: S) { let k = db.agent_key(1, p); sb.write_file(id, &key_file, k.as_bytes()).await; }\n\
             fn outer() { fn inner(sb: S) { sb.exec(id, &cmd, 30); } }\n#[test]\nfn not_this() { sb.write_file(id, \"x\", b\"\"); }\n\
             async fn hidden(sb: S, db: Db) { tokio::select! { _ = sb.write_file(id, &in_macro, b\"\") => {}, _ = tick() => {} } }\n\
             fn said(cfg: Config) -> J { json!({ \"k\": cfg.codex_api.as_ref().map(|a| a.key.clone()), \"g\": db.grok_auth(1) }) }\n",
        ),
        (PathBuf::from("/c/src/jobs/live.rs"), "trait T { fn put(&self, sb: S) { sb.write_file(id, &other, b\"\"); } }\n"),
    ]
    .into_iter()
    .collect();
    let read = |p: &Path| files.get(p).map(|s| s.to_string());
    let sites = scan(&read, &[Path::new("/c/src/lib.rs"), Path::new("/c/src/main.rs")]);
    let found = pairs(&sites, |_| true);
    for (at, what) in [
        ("jobs::boxes::after", "reads agent_key"),
        ("jobs::boxes::after", "sends write_file & key_file"),
        ("jobs::boxes::outer::inner", "sends exec & cmd"),
        ("jobs::live::T::put", "sends write_file & other"),
        ("jobs::boxes::hidden", "sends write_file (inside a macro)"),
        ("jobs::boxes::said", "reads the endpoint key"),
        ("jobs::boxes::said", "reads grok_auth"),
    ] {
        assert!(found.contains(&(at.to_string(), what.to_string())), "{at}: {what} not found in {found:#?}");
    }
    assert!(!sites.iter().any(|s| s.what.contains("\"t\"") || s.what.contains("\"x\"")), "test code is left out: {found:#?}");
    // And the check names both the new reader that sends and the new write.
    let e = check(&sites).expect_err("a second write path fails");
    assert!(e.contains("jobs::boxes::after") && e.contains("sends write_file & key_file"), "{e}");
}
