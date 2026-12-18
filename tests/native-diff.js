async function runNativeDiffTest(repo) {
  const wait = async (condition, label) => {
    const until = performance.now() + 15000;
    while (!condition()) {
      if (performance.now() > until) throw new Error(`Timed out: ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
  };
  const ensure = (condition, message) => { if (!condition) throw new Error(message); };
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const ready = () => wait(() => !document.body.classList.contains("is-busy"), "repository operation");
  await wait(() => document.querySelector("#repositoryName")?.title === repo, "repository loading");
  await ready();
  const pane = document.querySelector(".content-pane");
  const finishProgress = window.gitdeskLoading.begin({ target: pane, key: "native-loading-test", label: "Loading native review…" });
  try {
    await wait(() => pane.querySelector(':scope > [role="progressbar"]'), "native progress bar");
    const progress = pane.querySelector(':scope > [role="progressbar"]');
    ensure(progress.getAttribute("aria-label") === "Loading native review…", "native progress label is missing");
    ensure(progress.getAttribute("aria-valuenow") === null, "native progress fabricated a percentage");
    ensure(pane.getAttribute("aria-busy") === "true", "native loading region is not marked busy");
    ensure(progress.getBoundingClientRect().width > 0, "native progress bar is not laid out");
  } finally {
    finishProgress();
  }
  ensure(!pane.querySelector(':scope > [role="progressbar"]'), "native progress did not clear");
  document.querySelector('.file-row[data-file="oversized.json"] .file-path').click();
  await ready();
  await wait(() => document.querySelector("#diffView")?.textContent.includes("Diff preview unavailable"), "bounded oversized JSON preview");
  ensure(document.querySelectorAll("#diffView [data-diff-select]").length === 0, "oversized patch rendered selectable rows");
  const diff = document.querySelector("#diffView");
  document.querySelector('.file-row[data-file="file with spaces.txt"] .file-path').click();
  ensure(diff.classList.contains("content-outgoing") && diff.inert, "old native diff did not begin its exit");
  ensure(diff.textContent.includes("Diff preview unavailable"), "native diff was blanked while awaiting the next file");
  await ready();
  await wait(() => document.querySelectorAll("#diffView [data-diff-select]").length === 3000, "complete file diff");
  ensure(!diff.inert && !diff.classList.contains("content-outgoing"), "new native diff remained in its outgoing state");
  document.querySelector("#openDiffSearch").click();
  const search = document.querySelector("#diffSearch input");
  search.value = "scroll row 2999";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await wait(() => document.querySelector("#diffSearch output").textContent === "1 / 1", "native diff search");
  const foundText = () => [...diff.querySelectorAll(".diff-find-active")].map((mark) => mark.textContent).join("");
  await wait(() => foundText() === "scroll row 2999", "visible native active match");
  search.value = "";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  ensure(!diff.querySelector(".diff-find-match"), "clearing the search left native highlights");
  search.value = "scroll row 0";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await wait(() => foundText() === "scroll row 0", "native replacement match");
  ensure(document.querySelector("#diffSearch output").textContent === "1 / 1", "native replacement search retained old highlights");
  ensure([...diff.querySelectorAll(".diff-find-match")].every((mark) => mark.classList.contains("diff-find-active")),
    "native replacement search retained inactive highlights");
  document.querySelector("[data-find-close]").click();
  const buttons = () => [...diff.querySelectorAll("[data-diff-select]")];
  let checked = 0;
  for (const mode of ["unified", "split"]) {
    document.querySelector(`#${mode}Mode`).click();
    await wait(() => diff.dataset.layout === mode, "diff layout");
    for (const wrap of [true, false]) {
      if ((document.querySelector("#wrapDiffButton").getAttribute("aria-pressed") === "true") !== wrap)
        document.querySelector("#wrapDiffButton").click();
      await wait(() => diff.classList.contains("wrap-lines") === wrap, "line wrapping");
      diff.scrollTop = diff.scrollHeight;
      await frame();
      const row = diff.querySelector(mode === "unified" ? ".diff-line:last-child" : ".split-row:last-child");
      ensure(getComputedStyle(row).contentVisibility === "visible", "native rows defer painting");
      const bounds = row.getBoundingClientRect(), viewport = diff.getBoundingClientRect();
      ensure(bounds.top < viewport.bottom && bounds.bottom > viewport.top, "last native diff row is not laid out");
      const oldButton = buttons().at(-1);
      const top = diff.scrollTop;
      oldButton.click();
      await ready();
      await frame();
      ensure(buttons().length === 3000, "checking one native line hid the remaining changes");
      ensure(buttons().at(-1) === oldButton, "native checkbox staging rebuilt the full diff");
      ensure(oldButton.getAttribute("aria-checked") === "true", "native staged line did not become checked");
      ensure(buttons().at(-2).getAttribute("aria-checked") === "false", "native staging checked an unselected line");
      ensure(Math.abs(diff.scrollTop - top) <= 1, "native line staging jumped the scroll position");
      ensure(diff.textContent.includes("scroll row 0") && diff.textContent.includes("scroll row 2999"), "native review lost changes");
      oldButton.click();
      await ready();
      ensure(oldButton.getAttribute("aria-checked") === "false", "native line did not unstage");
      checked++;
    }
  }
  buttons().at(-1).click();
  await ready();
  await frame();
  return JSON.stringify({ engine: "WebKitGTK", modes: checked, rows: buttons().length, stagedLines: buttons().filter((button) => button.getAttribute("aria-checked") === "true").length, completeReview: true, oversizedPreviewHandled: true, stableScroll: true, progressFeedback: true });
}
