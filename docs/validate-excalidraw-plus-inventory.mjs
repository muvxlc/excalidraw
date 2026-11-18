import { readFile } from "node:fs/promises";

const path = process.argv[2] ?? "docs/excalidraw-plus-capabilities.md";
const markdown = await readFile(path, "utf8");
const lines = markdown.split(/\r?\n/);
const header = lines.findIndex((line) => line.startsWith("| Feature |"));
if (header < 0) {
  throw new Error("Feature matrix header missing");
}

const rows = [];
for (const line of lines.slice(header + 2)) {
  if (!line.startsWith("|")) {
    break;
  }
  const cells = line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
  if (cells.length !== 9) {
    throw new Error(`Expected 9 columns, got ${cells.length}: ${line}`);
  }
  rows.push(cells);
}
if (!rows.length) {
  throw new Error("Feature matrix has no rows");
}

const officialDomains = new Set(["plus.excalidraw.com"]);
const sources = new Map(
  [
    ...markdown.matchAll(
      /^\| (S\d+) \| (https?:\/\/[^ |]+) \| (\d{4}-\d{2}-\d{2}) \|/gm,
    ),
  ].map(([, id, url, date]) => [id, { url, date }]),
);
if (!sources.size) {
  throw new Error("No dated source URLs found in source registry");
}
for (const [index, row] of rows.entries()) {
  const [feature, claim, sourceDate, , , , priority, , disposition] = row;
  if (!feature) {
    throw new Error(`Row ${index + 1}: feature missing`);
  }
  if (!/\b2026-11-18\b/.test(sourceDate)) {
    throw new Error(`Row ${index + 1}: retrieval date missing`);
  }
  if (!/\bP[0-3]\b/.test(priority)) {
    throw new Error(`Row ${index + 1}: priority missing`);
  }
  if (
    !/^(existing|requested foundation|candidate|excluded-unknown)$/.test(
      disposition,
    )
  ) {
    throw new Error(`Row ${index + 1}: invalid disposition ${disposition}`);
  }
  const sourceIds = [...new Set((claim + sourceDate).match(/S\d+/g) ?? [])];
  if (!sourceIds.length) {
    throw new Error(`Row ${index + 1}: source URL missing`);
  }
  for (const id of sourceIds) {
    const source = sources.get(id);
    if (!source || source.date !== "2026-11-18") {
      throw new Error(`Row ${index + 1}: source URL/date missing for ${id}`);
    }
    const { url } = source;
    if (new URL(url).hostname !== [...officialDomains][0]) {
      throw new Error(`Row ${index + 1}: non-official source ${url}`);
    }
  }
}

const required = [
  /unlimited documents \/ scenes/i,
  /folders and collections/i,
  /cloud sync and dashboard/i,
  /edit\/view access management/i,
  /read-only sharing and embeds/i,
  /PDF and PPTX export/i,
  /voice and screen sharing/i,
  /presentations and live slides/i,
  /comments/i,
  /teams and user accounts/i,
  /AI quota/i,
  /bring your own AI key/i,
  /MCP/i,
  /public REST API/i,
];
const featureNames = rows.map(([feature]) => feature).join("\n");
for (const pattern of required) {
  if (!pattern.test(featureNames)) {
    throw new Error(`Required feature area missing: ${pattern}`);
  }
}

process.stdout.write(
  `PASS: ${rows.length} feature rows; URLs, dates, dispositions, priorities and required areas verified.\n`,
);
