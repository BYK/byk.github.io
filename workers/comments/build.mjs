import { build } from "esbuild";
import { rm, writeFile } from "node:fs/promises";

await rm("public", { recursive: true, force: true });
const result = await build({
  entryPoints: ["widget/comments.ts"],
  outdir: "public",
  bundle: true,
  splitting: true, // keeps sign-in out of the script every reader downloads
  format: "esm",
  target: "es2022",
  minify: true,
  sourcemap: true, // makes errors in Sentry readable
  chunkNames: "[name]-[hash]",
  metafile: true,
});
await writeFile(
  "public/_headers",
  `/*
  Access-Control-Allow-Origin: *
  X-Content-Type-Options: nosniff
/comments.js
  Cache-Control: public, max-age=300
/auth-*
  Cache-Control: public, max-age=31536000, immutable
/chunk-*
  Cache-Control: public, max-age=31536000, immutable
`,
);
for (const [file, { bytes }] of Object.entries(result.metafile.outputs)) {
  console.log(`${file}  ${(bytes / 1024).toFixed(1)} KB`);
}
