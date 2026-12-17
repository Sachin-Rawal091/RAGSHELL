const { execFileSync } = require("child_process");
const path = require("path");
const esbuild = require("esbuild");

const desktopRoot = path.resolve(__dirname, "..");

execFileSync(
  process.execPath,
  [path.join(desktopRoot, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.electron.json"],
  { cwd: desktopRoot, stdio: "inherit" }
);

// Bundle preload into a single self-contained CJS file so sandbox: true never fails on relative requires.
esbuild.buildSync({
  entryPoints: [path.join(desktopRoot, "src", "main", "preload.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron"],
  outfile: path.join(desktopRoot, "dist-electron", "preload.js"),
  sourcemap: false,
});
