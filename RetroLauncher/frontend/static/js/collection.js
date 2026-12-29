(function () {
  const VIEWS = [
    ["missing", "Missing", "Known releases that aren't in your ROM folder."],
    ["have", "Have", "Your file exactly matches a known release."],
    [
      "unverified",
      "Different copy",
      "The name matches, but the contents don't: often a modified, damaged or prototype copy, " +
        "or a .7z file, which can't be checked.",
    ],
    ["japan", "Japanese", "Files in your folder that are Japanese releases."],
    ["other", "Other known", "Recognised, but not a USA/Europe retail release: homebrew, prototypes, re-releases, other countries."],
    ["unknown", "Not recognised", "Files that match nothing in the list, such as hacks and translations."],
  ];

  const el = (id) => document.getElementById(id);
  let report = null;
  let view = "missing";

  function matchesFilters(game) {
    const region = el("region").value;
    if (game.unlicensed && !el("unlicensed").checked) return false;
    // "World" releases came out in both regions.
    return !region || game.regions.includes(region) || game.regions.includes("World") ||
      (region === "Europe" && game.regions.includes("United Kingdom"));
  }

  // Every row of a view as { title, detail }, before searching.
  function rowsFor(name) {
    if (["missing", "have", "unverified"].includes(name)) {
      return report.games
        .filter((g) => g.status === name && matchesFilters(g))
        .map((g) => ({
          title: g.title,
          detail: [g.regions.join(", "), g.unlicensed ? "unlicensed" : "", ...g.files]
            .filter(Boolean)
            .join(" · "),
        }));
    }
    return report.other_files
      .filter((f) => f.kind === name)
      .map((f) => ({ title: f.file, detail: f.identified_as || "" }));
  }

  function visibleRows() {
    const search = el("search").value.trim().toLowerCase();
    return rowsFor(view).filter((r) => `${r.title} ${r.detail}`.toLowerCase().includes(search));
  }

  function render() {
    const have = rowsFor("have").length;
    const different = rowsFor("unverified").length;
    const total = have + different + rowsFor("missing").length;
    el("summary").textContent =
      `You have ${have + different} of ${total} games` +
      (different ? ` (${different} of them a different copy)` : "") +
      `. Checked ${report.files_checked} files against the No-Intro list` +
      (report.list_version ? ` dated ${report.list_version}.` : ".");

    for (const btn of el("views").children) {
      btn.classList.toggle("active", btn.dataset.view === view);
      btn.querySelector(".count").textContent = rowsFor(btn.dataset.view).length;
    }
    el("explain").textContent = VIEWS.find(([name]) => name === view)[2];

    const rows = visibleRows();
    const container = el("rows");
    container.replaceChildren();
    for (const row of rows) {
      const div = document.createElement("div");
      div.className = "collection-row";
      div.dataset.nav = "";
      div.tabIndex = 0;
      const title = document.createElement("span");
      title.textContent = row.title;
      const detail = document.createElement("span");
      detail.className = "detail";
      detail.textContent = row.detail;
      div.append(title, detail);
      container.appendChild(div);
    }
    if (!rows.length) container.textContent = "Nothing here.";
  }

  function download() {
    const quote = (text) => `"${text.replace(/"/g, '""')}"`;
    const lines = visibleRows().map((r) => `${quote(r.title)},${quote(r.detail)}`);
    // The BOM makes Excel read accented titles correctly.
    const blob = new Blob(["\ufeffTitle,Details\r\n" + lines.join("\r\n")], { type: "text/csv" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `${report.platform_name} - ${view}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  function setView(name) {
    view = name;
    render();
  }

  async function init() {
    window.RetroNav.onBack = () => (window.location.href = "/settings.html");
    const platformId = new URLSearchParams(window.location.search).get("platform");
    try {
      const resp = await fetch(`/api/platforms/${platformId}/collection`);
      const body = await resp.json();
      if (!resp.ok) throw new Error(body.detail || resp.statusText);
      report = body;
    } catch (e) {
      el("summary").textContent = `Couldn't compare: ${e.message}`;
      return;
    }

    el("title").textContent = `${report.platform_name} collection`;
    for (const [name, label] of VIEWS) {
      const btn = document.createElement("button");
      btn.className = "nav-item";
      btn.dataset.nav = "";
      btn.dataset.view = name;
      btn.innerHTML = `<span>${label}</span><span class="count"></span>`;
      btn.addEventListener("click", () => setView(name));
      el("views").appendChild(btn);
    }
    el("controls").hidden = false;
    el("region").addEventListener("change", render);
    el("unlicensed").addEventListener("change", render);
    el("search").addEventListener("input", render);
    el("download").addEventListener("click", download);
    window.RetroNav.onCycle = (step) => {
      const names = VIEWS.map(([name]) => name);
      setView(names[(names.indexOf(view) + step + names.length) % names.length]);
    };
    render();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
