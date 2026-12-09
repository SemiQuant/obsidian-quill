import esbuild from "esbuild";
import { builtinModules } from "node:module";
import fs from "fs";
import path from "path";

const prod = process.argv[2] === "production";

// Copy build output into a vault's plugin folder. Path comes from .vault-path (gitignored).
const copyToVault = {
  name: "copy-to-vault",
  setup(build) {
    build.onEnd((result) => {
      if (result.errors.length || !fs.existsSync(".vault-path")) return;
      const dir = fs.readFileSync(".vault-path", "utf8").trim();
      if (!dir) return;
      fs.mkdirSync(dir, { recursive: true });
      for (const f of ["main.js", "manifest.json", "styles.css"]) fs.copyFileSync(f, path.join(dir, f));
      console.log(`[quill] copied to ${dir}`);
    });
  },
};

const ctx = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*", ...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
  format: "cjs",
  target: "es2020",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  minify: prod,
  outfile: "main.js",
  plugins: [copyToVault],
});

if (prod) {
  await ctx.rebuild();
  process.exit(0);
} else {
  await ctx.watch();
}
