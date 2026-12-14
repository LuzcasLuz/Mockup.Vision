[![Mockup Vision](docs/media/cover.jpg)](https://mockup.vision/)

**Mockup Vision turns a photo into a reusable mockup in your browser.**

Upload a photo or describe a scene. Mockup Vision finds the printable area, places the corner pins and fits your artwork to the surface. Save the setup once and you can swap designs without generating the photo again.

[Open Mockup Vision](https://mockup.vision/) · [Install the skill](#install-the-skill) · [Download the walkthrough (MP4, 1:20, English)](https://github.com/LuzcasLuz/Mockup.Vision/raw/refs/heads/main/docs/media/mockup-vision.mp4) · [Run locally](#run-locally)

<img src="docs/media/place.gif" width="100%" alt="Four corner pins mark the notebook. The first design fits the cover automatically. A second design turns the cover green in the same photo.">

Watch the crease in the red leather chair as the cover changes from white to green. The photograph stays put. Only the artwork changes.

## Try it with your own artwork

On [mockup.vision](https://mockup.vision/), open the stack of examples and choose **Notebook**. Clear the sample artwork and drop an image onto the left canvas. You’ll see it on the cover in perspective on the right.

Drag the artwork to move it, pull a handle to resize it or use the top handle to rotate it. If an edge needs a little work, open **Corner Pins** and adjust that corner. Save a **.mckp** project to use the same setup again.

**No API key needed** to edit or export a saved project or any of the seven examples. Try Posters, Box, Building, Notebook, Phone, Tablet or Tube.

## Install the skill

Use [Mockup Vision](skills/mockup-vision/SKILL.md) in your AI assistant. Run this in your project with [Node.js 22.20 or newer](https://github.com/vercel-labs/skills#install-a-skill) and choose your assistant.

```sh
npx skills add LuzcasLuz/Mockup.Vision --skill mockup-vision
```

Add `-g` to use it across projects. Start a new chat and try this request.

> Use Mockup Vision to show me four coffee pouch mockups in morning light. Let me pick one, then give me an editable Photoshop file, a .mckp project and a PNG.

New images and photo preparation use **Nano Banana 3** through Gemini or a connected MCP such as Magnific or Higgsfield. These steps can cost credits. To try it without generation, attach the [sample box](public/examples/box.mckp) and ask for a layered PSD.

Local exports use Chrome or Chromium with WebGL2 and Playwright. The renderer comes with the skill. You can also open a saved project at [mockup.vision](https://mockup.vision/) using **Load mockup**.

## Where Nano Banana 3 comes in

Preparing a new photo or generating a scene takes a Google API key. Click the **key icon** on the home screen. **Get** opens [Google AI Studio](https://aistudio.google.com/api-keys). Paste your own key with **⌘V** or **Ctrl+V**, click the arrow and review the notice before you agree.

<img src="docs/media/key.gif" width="100%" alt="Opening the Gemini panel, pasting a masked demo key and reviewing the notice before verification.">

The walkthrough uses a masked demo key and simulates verification. When you use your own key, the editor stores it in this browser until you remove it. Google receives the images or text you submit for processing. Preparing a photo can involve several paid requests. [Privacy and services](https://mockup.vision/privacy.html)

### Pick a scene

In **Create with Gemini**, try *A notebook on a red leather chair.* Add up to six reference images if you have a particular chair in mind. Use **Variation** to try other angles and lighting.

<img src="docs/media/choose.gif" width="100%" alt="Typing the brief, browsing the notebook photos and picking one to refine.">

Nano Banana 3 makes one 4K contact sheet. The browser splits it into **16 previews**. Choose a frame to refine at **1K**, **2K**, **4K** or **8K** when available. Already have a photo? Use **Load mockup** to skip this step.

## What makes the design follow the surface?

Open the **Tube** example and click **Layers**. Look for the blue map. Its colors describe which way each part of the tube faces, right down to the dents.

![The tube shown as surface IDs, normals, depth, shadows, glare and the finished design.](docs/media/passes.jpg)

1. **Find the print area.** Gemini 4 Neon identifies the objects, materials and printable surfaces.
2. **Separate the photo into maps.** Nano Banana 3 gives each surface a color ID and produces a clean white version, a cutout, depth and normals. A black version helps isolate reflections on glossy materials.
3. **Fit the artwork.** The app estimates the corners of each print area. A Rust solver running in WebAssembly calculates how to warp the artwork. WebGL2 draws it with the light from the photo. Swapping artwork reuses those maps locally.

## Check the fit

<img src="docs/media/box.gif" width="100%" alt="Artwork goes onto separate faces of a rotating box in the 3D editor.">

Rotate a box to reach another face or switch to **Flat**. Matching views can share a design while each panel keeps its own artwork. Use **Corner Pins** for perspective, **Label Wrap** for cylinders and **Warp** for folds.

<img src="docs/media/light.gif" width="100%" alt="Changing screen glow and film on a tablet in the editor.">

Raise **Screen Glow** and watch the light spill onto the bezel. **Film** adds grain and softens bright edges. For a transparent PNG, choose **Remove background**.

## Try a moving design

Drop a video onto the artwork canvas. Here a six-second loop of white and burgundy lettering plays under the reflections on the phone screen. The phone and the rest of the photograph stay still.

<img src="docs/media/motion.gif" width="100%" alt="Diagonal Mockup Vision lettering scrolls across the phone screen. The editor opens the MP4 export controls, then shows the result next to the original clip.">

## Keep editing or share the result

| What you need | Export |
| --- | --- |
| A finished image | **PNG**, **JPEG** or **WebP**. Export a gallery as a ZIP. |
| A moving design | **MP4** in browsers that support video export. |
| Layers in Photoshop | **PSD** with Smart Objects, masks, shadows and highlights. Choose **All** for the whole gallery. |
| A reusable scene | **.mckp** keeps the maps, crop and settings, with or without your artwork. |

<img src="docs/media/photoshop.gif" width="100%" alt="Exporting the laptop mockup as a PSD, opening the screen Smart Object and toggling the green artwork off and on in Photoshop.">

In Photoshop, double-click the **screen 01 · Edit Smart Object** thumbnail. The green lettering opens in its own document. Replace the artwork, save it and return to the mockup.

## What to check before you share

One photo gives you estimated proportions. You can't get production measurements or recover hidden faces. Check lettering, tight folds and edges around fingers. Photoshop can also render curves a little differently.

Editable projects may include uncropped photos and original media, so check them before sharing.

## Run locally

Use Node.js 24. The WebAssembly module is included.

```sh
git clone https://github.com/LuzcasLuz/Mockup.Vision.git
cd Mockup.Vision
npm ci --ignore-scripts
npm run dev
```

Read the [project guide](GUIDE.md) for shortcuts, builds and tests, or follow a photo through the [Gemini requests](src/engine/gemini/pipeline.ts), [Rust solver](crates/mockup-core/src) and [WebGL renderer](src/engine/gpu/MockupRenderer.ts).

If a surface gives you trouble, a close-up of where the design slips is especially helpful. [Open an issue](https://github.com/LuzcasLuz/Mockup.Vision/issues) with a sample you can share, your browser and what you expected. Please leave out client work and keys.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MPL 2.0](LICENSE) · [Example permissions](NOTICE) · [Third-party notices](public/THIRD-PARTY-NOTICES.txt)
