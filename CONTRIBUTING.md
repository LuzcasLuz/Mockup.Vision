# Contributing to Mockup Vision

Use a fresh clone and Node.js 24. The checked-in WebAssembly module works without a Rust installation. No API key, account or environment file is required to run the examples or tests.

```sh
npm ci --ignore-scripts
npm run dev
```

## Before a pull request

1. Start from `main` and keep each change focused. Describe the user-visible result and how to reproduce it.
2. Use synthetic data for tests. For editor changes, open a bundled example, place artwork, undo an edit and export the result. Include browser and device details for rendering issues.
3. Add new distributable files to `scripts/release-files.json` after reviewing them. The download includes the files on that list. Review rights, metadata, embedded layers and thumbnails before replacing any example or changing its checksum.
4. Run the checks below after staging your changes. Tests simulate Google responses.

```sh
node scripts/release.mjs --check-git
npm test
npm run build
cargo test --locked --manifest-path crates/mockup-core/Cargo.toml
```

For Rust changes, install the `wasm32-unknown-unknown` target, run `npm run build:wasm` and include the rebuilt module. Binaryen is optional.

## Updating the assistant skill

The [installer](https://github.com/vercel-labs/skills) copies only `skills/mockup-vision`. After changing the rendering engine or the WebAssembly module, run `node skills/build-skill.mjs` and commit the refreshed assets with their source. Run `node skills/build-skill.mjs --check` to verify them. Keep the skill in the GitHub-only list so the editor download stays independent.

To test distribution, run `npx skills add /path/to/Mockup.Vision --skill mockup-vision -a codex -y` from an empty directory. Use the installed copy to export the sample box and check for three embedded designs.

## Preparing examples

The app and tests use the prepared projects in `public/examples`. To refresh them, use the original single-photo exports named after the entries in `src/examples.ts`. Keep the originals outside the public directory.

```sh
npm install --no-save --package-lock=false sharp@0.35.6 fflate@0.8.4
node scripts/build-example-mockups.mjs /path/to/originals
```

Append an example ID such as `box` to the build command to refresh just that project. Review the generated `.mckp` and `.webp` pairs in `output/examples` before copying them to `public/examples` and updating the release checksums.

## Privacy and licensing

Keep keys, real projects, prompts, browser traces and client files out of commits, issues and screenshots. Check your Git author name and email before pushing. Report sensitive issues using the [security policy](SECURITY.md).

Submit only work you have permission to contribute under the [MPL 2.0](LICENSE). Document the origin and redistribution terms of added assets and update third-party notices for bundled dependencies.
