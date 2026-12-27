# Run Haven Desktop on macOS

This uses Haven Desktop's source build for local use. The packaged DMG and ZIP need a signed release to work normally after download.

## Prerequisites

- macOS on Apple silicon
- Node.js 22 LTS with npm
- Access to the private [`projectfridayco/haven-desktop`](https://github.com/projectfridayco/haven-desktop) repository

Install Node.js 22 LTS from the official [Node.js downloads page](https://nodejs.org/en/download). Use GitHub's **Download ZIP** for the private repository and extract the folder, or clone the repository if Git is already installed.

## Install and launch

Open Terminal, change to the extracted repository folder, and run:

```sh
npm ci
npm run desktop
```

The desktop uses its built-in pairing flow. A website `.env` file is not required. First-time semantic indexing downloads the CLIP model and caches it locally.

## Updates

Download and extract the latest source again, then run `npm ci` and `npm run desktop` from the new folder.
