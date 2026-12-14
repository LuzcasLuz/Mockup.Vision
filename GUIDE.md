# Mockup Vision

A browser-based mockup editor built with React, TypeScript, Rust, WebAssembly and WebGL2. Try the included examples or open a prepared project without a key. Preparing a new photo or generating previews uses a separate Google service.

[Open the editor](https://mockup.vision/) · [Try examples](#try-the-editor) · [Run locally](#development) · [Contribute](CONTRIBUTING.md) · [Report a security issue](SECURITY.md)

| Posters | Box | Building | Notebook | Phone | Tablet | Tube |
| --- | --- | --- | --- | --- | --- | --- |
| ![Posters](public/examples/posters.webp) | ![Box](public/examples/box.webp) | ![Building](public/examples/building.webp) | ![Notebook](public/examples/notebook.webp) | ![Phone](public/examples/phone.webp) | ![Tablet](public/examples/tablet.webp) | ![Tube](public/examples/tube.webp) |

## License and privacy

The original source is available under the [Mozilla Public License 2.0](LICENSE). See [NOTICE](NOTICE) for the example permissions and [third-party notices](public/THIRD-PARTY-NOTICES.txt) for libraries. The font is hosted locally under the [SIL Open Font License](public/fonts/OFL.txt).

Open the key panel and choose **?** for privacy, licenses and the source download. **Get** opens Google AI Studio. Before checking a key or using AI for the first time, review and accept the terms. Removing the key also clears this choice. See the [privacy and service information](public/privacy.html). Google receives your description and references when you generate previews. Processing a photo can make several paid requests. The editor discards the description after submission and omits it from local recovery, project files, and later refinement. Your key stays in localStorage until removed and is sent to Google in request headers. Session recovery uses IndexedDB.

**Before sharing**, review the visible content and the project name. Editable files include uncropped photographs. With artwork enabled, video files may include metadata or audio. Use a flattened export for sharing only the final view. Previously downloaded files are not updated automatically.

## Features

- Request 16 previews as one 4 × 4 sheet in 4K. The editor extracts lossless PNG tiles. Choose which images to refine.
- **Processing size** applies to imported photos and selected variations. Choose 1K, 2K, **4K** (default) or 8K. In 1K and 2K modes the editor reduces larger photos locally to 1024 or 2048 pixels on the long side. Keep your original for higher resolution work.
- **Photo reconstruction** asks Gemini to recreate selected previews and smaller uploads directly at the chosen size up to 4K. It uses the original framing and lighting to infer fine texture and clean up compression artifacts. For 8K, the editor first reconstructs at 4K if needed, then requests an upscale. Uploads that already meet the target skip reconstruction. Each model request can incur a charge. Check fine details and lettering in Studio because AI can change them.
- **Art direction** defaults to editorial product photography for design case studies. A 100mm or 150mm lens, a close composition and restrained surroundings keep attention on the design. Specify a different lens, period, lighting or framing in the description to override those defaults. For exact hardware, attach product references. Variation controls how far the camera and light move within that brief. Refinement follows the chosen photograph without resending the description.
- Map designs onto flat, multi-face, cylindrical and flexible objects. The Rust solver uses double-precision Gaussian elimination with partial pivoting for planar projections.
- Place still images or video on the artwork canvas. Export PNG, JPEG, WebP, MP4, PSD or editable projects. Browser codec support and device limits vary.

- **Shared artwork gallery** groups matching product parts across views. Opposite pages, different box faces and different device types have independent boards. Up to six reference images and a variation control guide generation.
- **Layered PSD** exports the current photo by default. Choose **All** to include the whole gallery in one PSD with the other photos in hidden folders. Each design is an embedded Smart Object. Equivalent instances reference the same design. Visible groups use separate masks, Multiply shadows and Screen highlights.
- **Film simulation:** One control from 0–300%, initially 16% on newly processed images, combines exposure-dependent grain, highlight-edge red halation, neutral diffusion bloom and radial lens/chromatic aberration. Grain is stable in stills and changes per video frame. It is an emulation, not a calibrated named film stock.
- **Editable projects** save layers, masks, UV fields, 3D geometry, crop and optional artwork in a single `.mckp` file.

## Try the editor

Choose **Load mockup** or drop a `.mckp` file anywhere in the app to open it directly in Studio. If the current project has unsaved edits, you can save, discard or cancel the switch.

Click or tap the stack of photos beside the key icon on Home, then choose one of the seven examples. Press Escape or click outside to fold the stack. Only the selected project downloads. The examples need no API key. Your previous local session is preserved until you edit an example. Clear the sample artwork, then tap or click the empty canvas to add your design.

Use Cmd/Ctrl+Z to undo and Cmd/Ctrl+Shift+Z or Ctrl+Y to redo. A crop, corner adjustment or drag counts as one gesture. History follows edits across photos. Cmd/Ctrl+S opens the editable project format. If you undo a saved edit, the editor warns you before leaving until you return to the saved revision or save again.

## Batches and exports

The editor prepares smaller project images locally after the preview is ready and editing pauses. It reuses unchanged images between saves. Working photos and lighting passes can use high-quality lossy WebP at native dimensions. Artwork, masks, depth, normals and surface IDs use lossless compression. The editor keeps the original working data in the current session. Browser support and image content affect file size.

PSD exports use lossless ZIP compression for layer pixels where supported. Smart Objects and masks stay editable. You can dismiss the export panel while a project or PSD is being prepared and keep editing. The file reflects the project when you clicked **Download**.

During generation, the percentage estimates progress between processing steps. A single headline rotates every six seconds and changes immediately when the next step starts. When several maps run together, the headline follows the oldest unfinished step. Both the headline and the counter pause when a batch needs your input.

The editor recognizes common English and Portuguese product names in the brief or filename, then uses the photo analysis to refine the category. Headlines draw on a built-in set of phrases for different products, reference images, variation settings and output sizes. They require no extra requests and never quote the brief or filename.

Each project can contain up to 100 photos. To recover a larger file from an earlier version, select one group of images when opening it. Save that part separately and reopen the original to select the next group.

Uploads and refinement can start in parallel. The editor prepares maps for up to three photos at once and limits the tab to six simultaneous map requests. A single photo can use four requests at once. A two-photo batch can use three per photo, and larger batches can use two per photo. The gallery keeps selection order. Large batches can use more memory and hit Google rate limits.

Once all images have finished or failed, you can retry a failed image, skip to the next error or open the finished images. Retry keeps completed photos and reuses the current master when available. Once Google returns an 8K job ID, a temporary status failure resumes the same job. This recovery works in the current tab while the original inputs are retained. If Google never confirmed a job ID, another attempt can create a new request.

The editor crops each preview to the requested ratio before refinement. Image export sizes are upper limits. **Original** uses the native crop. The panel shows the expected dimensions, including per-photo sizes for ZIP exports. Removing transparent margins can reduce the final PNG size. MP4 options reflect available encoder sizes for the chosen frame rate, up to 3840 px on the long side.

## Development

```bash
# Use Node.js 24 and the locked dependencies
npm ci --ignore-scripts

# Run local dev server
npm run dev

# Optional rebuild. Install Rust, the wasm32-unknown-unknown target and optionally Binaryen.
npm run build:wasm

# Production build (ready for Vercel)
npm run build
```

## Distributing a build

For Vercel, import the repository with the root directory set to the repository root, select Node.js 24 and use `main` for production. The included `vercel.json` sets installation, build, output and response headers. Leave environment variables empty. Each person supplies their own key in the browser if they opt into AI features.

Run `npm run build` and serve the contents of `dist`. Keep the source download, notices and license links available to recipients. The build packages only files listed in `scripts/release-files.json`. Review that list before adding sources. Keep local credentials and personal work outside the source tree. Never put secrets in client-side environment variables. Deploy on a dedicated origin over HTTPS. Review the privacy page, hosting logs, local requirements, audience and service agreements for your deployment.

For contributions, send only files you have rights to share under the project license. Include provenance for new dependencies and assets. Use synthetic test data. Never attach real projects, access keys or private generation requests to issues, pull requests or traces.

## Local checks

```bash
npm test
npm run build
cargo test --manifest-path crates/mockup-core/Cargo.toml
```

`npm test` runs type checking and the placement, history, export, Gemini and project regression suites, plus privacy checks. Gemini tests use simulated responses and do not need a key.

Multi-image `.mckp` archives use a version 2 project manifest and store each prepared photograph as an individual `.mckp` scene. The editor uses depth maps for optical depth of field and organic surface warping.

## Editing on the mockup

Paste an image with **Cmd+V** or **Ctrl+V** to add a layer to the active face. You can also drop an image or video onto the artwork canvas or directly onto the photo. On a box, the outline shows which face will receive the file. If a website only provides a link when you drag, use **Copy Image** and paste instead.

Click or touch the artwork in the photo to select it. Drag to move, pull a corner to scale, pull an edge to stretch, or use the circular handle to rotate. The controls follow the face in perspective. Use the arrow keys for fine adjustments, hold Shift for larger steps, and press Escape or click outside to finish. Double-click or double-tap the photo background to crop. Click outside the selection to apply the crop. Use the magnifier to inspect the original detail and scroll to adjust the zoom.

### Surfaces, projections and maps

The right panel shows incoming maps for the first photo. Opening a project plays a short sequence of the available layers. Click or press a key to start editing immediately. Empty surfaces display a projected checkerboard until you place artwork. This preview stays out of the saved image, video and PSD.

The editor waits up to two minutes per map. If a required map times out or Google rejects it, the pause dialog identifies the pass. Choose **Save prepared photo** to keep a copy of the photo. **Retry and continue** reuses completed maps in the current session. Depending on the rejection it can simplify the request or send a smaller reference image while keeping the original output resolution request. Going back stops the browser from waiting. Google may still bill the original request. The editor never retries a map automatically.

Open **Layers** to browse the thumbnail strip. It skips missing and transparent maps, empty lighting passes and blank occlusion masks. If a map failed without a usable preview, choose **Retry** on **Final**. Tap a thumbnail, drag across the strip with a mouse, or use the left and right arrow keys. Swipe to see more thumbnails on a phone. Closing the panel returns to **Final**.

Choose **Mask** to inspect coverage in black and white. Turn on **Overlay** to compare it with the photo. The download button saves the applied mask in grayscale. When a separate mask is available, choose **AI mask** to download the original transparent PNG. **Surface IDs** identifies individual printable faces. **Cutout RGBA** isolates the whole physical product.

For background removal, the editor requests an opaque map of the full photo. Black marks the background, red marks the editable surfaces and white marks the rest of the product. The editor checks the red areas against **Surface IDs** and applies the silhouette to the blank template locally. This keeps each product in its original position, including the space between copies. A misaligned result leaves the previous cutout or the full photo in place. Choose **Remove background** to request a new cutout if none is available. Google may charge for the request.

For maps with AI source data, use **Regenerate** in the top left of the photo. The confirmation names the source map that Google will generate. While it runs, the preview blurs and the timer shows elapsed minutes and seconds. Closing **Layers** leaves the request running. A failed request keeps the previous map and offers **Retry**.

Open **Layers → Blank template** to inspect or download the base used by the editor, renders and PSD. Transparent artwork and gaps reveal this base. The editor combines the **White plate** with the background using the detected surfaces, mask and product cutout. It preserves foreground obstructions. If the white plate fails, the editor fills detected print areas with plain white. Choose **Generate** to restore material texture and lighting.

After validating **Surface IDs**, the editor requests the **White plate**. It then uses the cleaned image to request the cutout, depth, normals and optional **Black plate** in parallel. It derives **Shadows** and **Glare** from the plates. Older projects with saved surface IDs and masks prepare the base locally when reopened. Save a new copy to keep it.

For an existing project with a saved white plate, choose **Layers → Shadows → Rebuild lighting** to recalculate both lighting maps locally. This keeps your artwork and settings. If unwanted marks remain in a source plate, use **Regenerate** on that plate. Google may charge for regeneration.

Use **Sliders → Mask Offset** to expand (+) or shrink (−) the printable area of the current photo by up to 8 pixels. Arrow keys move by 0.25 photo pixels, or 1 pixel with Shift. New photos start at +2 px. Double-click to return to +2 px or set the slider to zero for the original coverage. The adjustment applies to the preview, saved mask, renders and PSD layer masks. It leaves the AI source, object cutout and seams between adjoining faces intact.

For each photo, Gemini 4 Neon identifies the objects and up to 32 printable regions. Nano Banana 3 receives five map requests for surface IDs, product cutout, camera-space normals, depth and white material. Reflective materials also request a black exposure. Each request can incur a charge. In 1K and 2K modes every map uses the selected size, including when you regenerate it after reopening a project. In 4K and 8K modes large photos request 4K for the IDs, cutout and any manually requested mask and 2K for other maps. Large opaque photo references use high-quality JPEG to reduce upload time. Transparent references and returned maps use PNG. See the [visual perception guide](https://aistudio.google.com/learn/visual-perception-with-nano-banana-3) and [image generation documentation](https://aistudio.google.com/docs/image-generation#native-alpha-transparency).

The editor builds the print mask locally from **Surface IDs** at their native resolution. Rust and WebAssembly smooth stair steps along the outline while keeping gaps, foreground obstructions and the boundaries between adjacent faces intact. Missing or misaligned **Surface IDs** still pause processing.

Check the result in **Layers → Mask → Overlay**. Choose **Generate** to request a separate alpha mask from Google. This optional request can incur a charge. The editor checks the returned mask against each surface and foreground obstruction. If the request fails or the mask does not fit, the current mask stays in place.

Previously saved projects open with their existing mask. Older projects with saved color IDs can reuse those shapes via **Layers → Mask → Use saved Surface IDs** or request a dedicated alpha mask from Google.

For a rigid box with a visible top, front and side, the editor matches shared corners and fits all three dimensions and the camera together. The 3D view, flat boards and exported net use these proportions. Mask Offset adjusts coverage independently of the measurements. A single photo provides relative dimensions only. When the corners are insufficient or inconsistent, the editor uses the estimated face ratios.

The app fits planes and combines orientation and relative depth with visible contours on a 65 × 65 deformation grid. A strong bend or an occluded area remains an estimate. Use **Corner Pins** to adjust a projection. **Warp** changes the deformation of the active curved board. **Label Wrap** controls the visible width around a cylinder. Paper pages appear side by side. Use **Join spread** to span both, and **Split pages** to return to independent boards.

The GPU reserves six dedicated artwork textures. Additional independent boards share a texture array at 1024 or 2048 pixels per slot, depending on count. Stills use tiled rendering at the chosen document resolution up to the master size. 8K and large layered files require sufficient GPU and browser memory. A standard PSD has a size limit, so particularly large projects may require a smaller export size.

Save a `.mckp` project to preserve the original maps, deformation grids, materials and adjustments. PSD exports omit the original maps. Enable **Processed maps** to add a hidden group of applied maps, including normalized U and V coordinates in red and green. Leave it off for faster exports. The editable masks and lighting layers are included either way.

On glass screens, **Sliders → Screen Glow** spreads light from visible artwork highlights across the display, bezel and nearby objects. When the effect is visible, the PSD includes a separate **Screen Glow** layer in **Canvas finish**. You can adjust its opacity or hide it. Export again to recalculate the glow after changing the artwork.

Photoshop uses the embedded design and cubic warp envelope to recalculate curved artwork after an edit. Fine folds can differ from the original GPU projection.

## Shared visual system

All interface tokens live in [`src/design/tokens.ts`](src/design/tokens.ts). Panels, pills, fields, segmented controls and tactile sliders are shared components in `src/components/ui`. See the [visual-system guide](src/design/README.md) before adding interface controls.

Film settings travel with `.mckp` projects. Legacy files keep their original appearance. Still exports apply film after tile assembly to avoid seams. When corrections are needed, the PSD image folder includes a `Canvas finish` group with Multiply and Screen layers for the residual lighting, lens and film effects. The artwork remains in shared Smart Objects. These correction layers capture the exported frame. Photoshop does not recompute the highlight or lens simulation when the artwork is subsequently edited. Halation is restricted to bright boundaries, following the secondary-exposure mechanism described in [Kodak's film reference](https://www.kodak.com/content/products-brochures/Film/kodak-essential-reference-guide-for-filmmakers.pdf).
