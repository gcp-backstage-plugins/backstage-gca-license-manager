# Diagram sources

The two diagrams of the README, light and dark, are generated from code in the Excalidraw style:

| Diagram | Shows | Follows |
|---|---|---|
| `functional*.svg` | The path of a license request | `plugins/gca-license-manager/src/components/MyLicensePage.tsx`; in `plugins/gca-license-manager-backend/src`: `service/requests.ts`, `service/fulfilment.ts`, `service/adminRouter.ts`, `jobs/` |
| `architecture*.svg` | Packages, what they call, what surrounds them | `plugins/*/package.json` and `src/index.ts`, `plugins/gca-license-manager-backend/src/plugin.ts` and `wiring.ts`, `templates/`, `.github/workflows/` |

- `gen.py OUTDIR`: the layout as code, with fixed seeds. **Edit this file**, never the generated ones. It writes the
  four `.excalidraw` scenes, which open on excalidraw.com.
- `render.py OUTDIR NAME...`: exports each scene to a self-contained `.svg` (font embedded, no external URL) and a
  `.png` preview, then stamps the SVG with `.harness/scripts/diagrams-render.py --stamp`.

CI runs `python3 .harness/scripts/diagrams-render.py --check`: it fails when an SVG is not the stamped export of its
scene. There is no `.json` source here: the scenes are the harness's "scene-only" diagrams.

`render.py` needs headless Chrome (`$CHROME`) and a tools folder that is not committed (`$EXCALIDRAW_TOOLS`). Build
it once, outside the repository (Node.js and npm):

```sh
tools=$HOME/.cache/excalidraw-tools && mkdir -p "$tools" && cd "$tools"
npm init -y >/dev/null
npm install --no-fund --no-audit --save-exact \
  @excalidraw/excalidraw@0.18.0 react@18.3.1 react-dom@18.3.1 esbuild@0.25.12
printf '%s\n' 'export { exportToSvg } from "@excalidraw/excalidraw";' >entry.js
npx esbuild entry.js --bundle --minify --format=iife --global-name=ExcalidrawLib \
  --define:process.env.NODE_ENV='"production"' --define:import.meta.env='{}' \
  --define:import.meta.url='"http://localhost/"' --loader:.css=empty \
  --outfile=excalidraw.bundle.js
mkdir -p fonts && cp -R node_modules/@excalidraw/excalidraw/dist/prod/fonts/Excalifont fonts/
```

Then, from the root of the repository:

```sh
python3 docs/diagrams/gen.py docs/diagrams
EXCALIDRAW_TOOLS=$HOME/.cache/excalidraw-tools python3 docs/diagrams/render.py docs/diagrams \
  functional functional-dark architecture architecture-dark
python3 .harness/scripts/diagrams-render.py --check
rm docs/diagrams/*.png   # previews: look at them, do not commit them
```

Update a diagram in the same PR as the code it describes. Draw only what the code does; no adopter value in a label.
