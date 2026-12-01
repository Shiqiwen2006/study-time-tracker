import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  ACTIVITY_ENDPOINT, hostnameOnly, normalizeToken, browserKind,
  isPopupSender, activitySnapshot, localDocumentKind,
} from "../protocol.mjs";

test("outbound host extraction removes paths, credentials, ports, search and fragments", () => {
  assert.equal(hostnameOnly("https://alice:password@GitHub.com:443/org/private?secret=abc#secret"), "github.com");
  assert.equal(hostnameOnly("https://ARXIV.ORG./pdf/1234.5678"), "arxiv.org");
  assert.equal(hostnameOnly("https://github.com.example.org/path"), "github.com.example.org");
  assert.equal(hostnameOnly("https://github.com@evil.example/path"), "evil.example");
});

test("internal, local-file, data and malformed URL schemes never become domains", () => {
  for (const url of ["chrome://newtab", "edge://settings", "file:///C:/secret.pdf", "data:text/html,secret", "javascript:alert(1)", "blob:https://github.com/abc", "about:blank", "not a URL", "", null]) {
    assert.equal(hostnameOnly(url), null);
  }
});

test("only a focused normal window's active non-incognito tab yields a domain", () => {
  const window = { id: 10, focused: true, type: "normal", state: "normal", left: -1000, top: 0, width: 1000, height: 700 };
  const tab = { id: 20, windowId: 10, active: true, incognito: false, url: "https://arxiv.org/pdf/secret" };
  const active = activitySnapshot("edge", window, tab);
  assert.equal(active.domain, "arxiv.org");
  assert.equal(active.browser, "edge");
  assert.deepEqual(active.window_bounds, { left: -1000, top: 0, width: 1000, height: 700 });
  for (const change of [{ focused: false }, { type: "popup" }, { state: "minimized" }, { incognito: true }]) {
    assert.equal(activitySnapshot("chrome", { ...window, ...change }, tab).domain, null);
  }
  for (const change of [{ active: false }, { windowId: 11 }, { incognito: true }, { url: "chrome://settings" }]) {
    assert.equal(activitySnapshot("chrome", window, { ...tab, ...change }).domain, null);
  }
  assert.equal(activitySnapshot("chrome").domain, null);
  assert.equal(activitySnapshot("chrome").focused, false);
});

test("serialized snapshot contains no URL, title, content or arbitrary tab properties", () => {
  const snapshot = activitySnapshot("chrome", { id: 1, focused: true, type: "normal" }, {
    windowId: 1, active: true, url: "https://github.com/private-repo?secret", title: "private title", body: "private body", password: "secret",
  });
  assert.deepEqual(Object.keys(snapshot).sort(), ["browser", "domain", "focused", "incognito", "local_document", "window_bounds", "window_id"]);
  assert.equal(JSON.stringify(snapshot).includes("private"), false);
  assert.equal(JSON.stringify(snapshot).includes("secret"), false);
});

test("local reading classification requires explicit file access and only returns allowed categories", () => {
  const types = {
    pdf: "pdf", epub: "ebook", txt: "text", md: "text", html: "web", htm: "web", xhtml: "web", csv: "table",
    svg: "image", png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", bmp: "image", avif: "image",
  };
  for (const [extension, kind] of Object.entries(types)) {
    const url = `file:///C:/Private%20Folder/reading.${extension.toUpperCase()}?private=query#page=3`;
    assert.equal(localDocumentKind(url, true), kind);
    assert.equal(localDocumentKind(url), null);
    assert.equal(localDocumentKind(url, false), null);
    assert.equal(localDocumentKind(url, "true"), null);
  }
  assert.equal(localDocumentKind("file:///C:/%E8%AE%BA%E6%96%87%2Epdf", true), "pdf");
  assert.equal(localDocumentKind("file://localhost/C:/paper.pdf", true), "pdf");
});

test("local media, directories, unknown extensions and URL tricks cannot become reading activity", () => {
  for (const url of [
    "file:///C:/", "file:///C:/notes.pdf/", "file:///C:/folder", "file:///C:/no-extension",
    "file:///C:/movie.mp4", "file:///C:/movie.webm", "file:///C:/movie.mkv", "file:///C:/audio.mp3", "file:///C:/audio.wav",
    "file:///C:/movie.mp4?pretend=paper.pdf", "file:///C:/movie.mp4#paper.pdf", "file:///C:/paper.pdf.exe",
    "file:///C:/archive.pdf/movie.mp4", "file:///C:/private.pdf%00", "file:///C:/private%2Fbook.pdf",
    "file:///C:/private.pdf:stream", "file:///C:/bad%ZZ.pdf", "file:///C:/private%5Cbook.pdf",
    "file://server/share/private.pdf", "file:////server/share/private.pdf", "file://///server/share/private.pdf",
    "file:///%2Fserver/share/private.pdf", "file:///%5Cserver/share/private.pdf",
    "https://arxiv.org/paper.pdf", "chrome://settings/paper.pdf",
    "chrome-extension://viewer/index.html?file=file:///C:/paper.pdf", "blob:file:///C:/paper.pdf", "not a URL", null,
  ]) assert.equal(localDocumentKind(url, true), null, String(url));
});

test("locally displayed study text, configuration and source files share only the text category", () => {
  for (const extension of [
    "log", "markdown", "json", "jsonl", "ndjson", "jsonc", "xml", "yaml", "yml", "toml", "ini", "cfg", "conf",
    "rst", "adoc", "org", "tex", "bib", "py", "pyw", "js", "mjs", "cjs", "jsx", "ts", "tsx", "vue", "svelte",
    "css", "scss", "less", "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "java", "kt", "kts", "go", "rs",
    "rb", "php", "swift", "sh", "bash", "zsh", "ps1", "psm1", "sql", "r", "jl", "lua",
  ]) {
    assert.equal(localDocumentKind(`file:///C:/study/source.${extension.toUpperCase()}`, true), "text");
    assert.equal(localDocumentKind(`file:///C:/study/source.${extension}`, false), null);
  }
  for (const extension of ["exe", "dll", "class", "pyc", "wasm", "zip", "docx", "xlsx"]) {
    assert.equal(localDocumentKind(`file:///C:/study/source.${extension}`, true), null);
  }
});

test("local document snapshots require foreground eligibility and never carry a file path or filename", () => {
  const window = { id: 10, focused: true, type: "normal", state: "normal" };
  const tab = { id: 20, windowId: 10, active: true, incognito: false, url: "file:///C:/private-person/secret-paper.pdf?token=secret#private", title: "secret-paper.pdf" };
  const snapshot = activitySnapshot("edge", window, tab, true);
  assert.equal(snapshot.local_document, "pdf");
  assert.equal(snapshot.domain, null);
  for (const marker of ["file:", "private", "secret", "C:/", ".pdf", "token="]) assert.equal(JSON.stringify(snapshot).includes(marker), false);
  assert.equal(activitySnapshot("edge", window, tab, false).local_document, null);
  for (const change of [{ focused: false }, { type: "popup" }, { state: "minimized" }, { incognito: true }]) {
    assert.equal(activitySnapshot("edge", { ...window, ...change }, tab, true).local_document, null);
  }
  for (const change of [{ active: false }, { windowId: 11 }, { incognito: true }]) {
    assert.equal(activitySnapshot("edge", window, { ...tab, ...change }, true).local_document, null);
  }
  const website = activitySnapshot("edge", window, { ...tab, url: "https://arxiv.org/paper.pdf" }, true);
  assert.equal(website.local_document, null);
  assert.equal(website.domain, "arxiv.org");
});

test("manifest explicitly requests local files without injecting content scripts or broad remote access", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*", "file:///*"]);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.incognito, "not_allowed");
});

test("web pages and content scripts cannot invoke popup-only pairing controls", () => {
  const url = "chrome-extension://our-extension/popup.html";
  assert.equal(isPopupSender({ id: "our-extension", url }, "our-extension", url), true);
  assert.equal(isPopupSender({ id: "our-extension", url, tab: { id: 1 } }, "our-extension", url), false);
  assert.equal(isPopupSender({ id: "our-extension", url: "https://github.com" }, "our-extension", url), false);
  assert.equal(isPopupSender({ id: "other-extension", url }, "our-extension", url), false);
});

test("pairing accepts only sufficiently long hex tokens and has a fixed local destination", () => {
  assert.equal(normalizeToken("  " + "ab".repeat(32) + "  "), "ab".repeat(32));
  for (const token of ["abc", "g".repeat(64), "abc\r\nAuthorization: other", "a".repeat(33), null]) assert.equal(normalizeToken(token), null);
  assert.equal(ACTIVITY_ENDPOINT, "http://127.0.0.1:47831/v1/activity");
  assert.equal(browserKind("Mozilla/5.0 Chrome/130.0 Edg/130.0"), "edge");
  assert.equal(browserKind("Mozilla/5.0 Chrome/130.0"), "chrome");
});
