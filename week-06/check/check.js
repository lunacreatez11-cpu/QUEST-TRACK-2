// Check tool: makes sure every picture and sound the game uses is in the assets folder.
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
const html = fs.readFileSync(indexPath, "utf8");
const used = [...new Set([...html.matchAll(/["'](assets\/[^"']+)["']/g)].map(m => m[1]))];

let ok = true;
console.log("Files the game uses:");
for (const file of used) {
  const found = fs.existsSync(path.join(gameDir, file));
  console.log((found ? "  OK       " : "  MISSING  ") + file);
  if (!found) ok = false;
}

const assetsDir = path.join(gameDir, "assets");
const onDisk = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir).map(f => "assets/" + f) : [];
const unused = onDisk.filter(f => !used.includes(f));
if (unused.length) {
  console.log("\nIn assets but not used by the game:");
  for (const f of unused) console.log("  " + f);
}

console.log(ok ? "\nAll good! Every file the game needs is there." : "\nSomething is missing. Fix the files marked MISSING.");
process.exit(ok ? 0 : 1);
