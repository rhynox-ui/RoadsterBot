# Sticker art

How the 50 Roadster stickers are drawn. `char.js`: Roadster Man. `real.js`: the 3D car. `stage.js`: bundle with esbuild to `stage.out.js` (needs three).
`node run.cjs static`, `node run.cjs video`, then `node pack.cjs` writes the two uploads into the website repo.
Paths and fonts (@fontsource) are set at the top of `run.cjs` and `pack.cjs`.
