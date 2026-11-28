// Check tool: makes sure every picture, sound and app file the page uses is really there.
// Run it from the week folder:   node check/check.js
const fs = require("fs");
const path = require("path");

const gameDir = path.join(__dirname, "..");
const indexPath = path.join(gameDir, "index.html");
if (!fs.existsSync(indexPath)) {
  console.log("No index.html in " + gameDir + " yet, so there is nothing to check.");
  console.log("Make the app's index.html first, then run this again.");
  process.exit(0);
}
// Look in index.html, and also in the app's manifest and service worker if they exist.
const sources = ["index.html", "manifest.webmanifest", "sw.js"].filter(f => fs.existsSync(path.join(gameDir, f)));
const text = sources.map(f => fs.readFileSync(path.join(gameDir, f), "utf8")).join("\n");
const assetRefs = [...text.matchAll(/["'](?:\.\/)?(assets\/[^"']+)["']/g)].map(m => m[1]);
// Files the service worker saves for offline use, like "./index.html".
const swRefs = fs.existsSync(path.join(gameDir, "sw.js"))
  ? [...fs.readFileSync(path.join(gameDir, "sw.js"), "utf8").matchAll(/["']\.\/([^"'\/][^"']*)["']/g)].map(m => m[1])
  : [];
const used = [...new Set([...assetRefs, ...swRefs])];

let ok = true;
console.log("Checked: " + sources.join(", "));
console.log("Files the app uses:");
for (const file of used) {
  const found = fs.existsSync(path.join(gameDir, file));
  console.log((found ? "  OK       " : "  MISSING  ") + file);
  if (!found) ok = false;
}

const assetsDir = path.join(gameDir, "assets");
const onDisk = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir).map(f => "assets/" + f) : [];
const unused = onDisk.filter(f => !used.includes(f));
if (unused.length) {
  console.log("\nIn assets but not used by the app:");
  for (const f of unused) console.log("  " + f);
}

console.log(ok ? "\nAll good! Every file the app needs is there." : "\nSomething is missing. Fix the files marked MISSING.");
process.exit(ok ? 0 : 1);
