/**
 * Safe DOM helpers that avoid innerHTML assignments and support JSON snapshot export.
 */

/**
 * Mount trusted Foundry-enriched HTML (e.g. TextEditor.enrichHTML output) into a container
 * using DOMParser + replaceChildren so no raw innerHTML assignment is ever executed.
 */
export function mountParsedHtml(container, htmlString) {
  if (!container) return;
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<body>${String(htmlString ?? "")}</body>`, "text/html");
  container.replaceChildren(...Array.from(doc.body.childNodes));
}

/**
 * Trigger a client-side JSON file download (used for Session Rollback backup export).
 */
export function downloadJson(filename, payload) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
