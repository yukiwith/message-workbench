# React Bits background sources

The following JavaScript and CSS components are adapted from the official free React Bits registry entries. The upstream copyright and complete MIT + Commons Clause notice are retained in `LICENSE.md`.

- FluxLines: https://reactbits.dev/r/FluxLines-JS-CSS.json
- AeroShards: https://reactbits.dev/r/AeroShards-JS-CSS.json
- GradientWaves: https://reactbits.dev/r/GradientWaves-JS-CSS.json
- Upstream license: https://github.com/DavidHDev/react-bits/blob/main/LICENSE.md

The workbench keeps the rendering sources self-contained in this directory. The adapters in `../BackgroundArt.jsx` provide the production settings, lifecycle handling, static CSS fallback, visibility and reduced-motion checks, and pointer-interaction gating. AeroShards exposes an optional `onFirstFrame` callback for keeping its CSS fallback visible while its renderer initializes.

AeroShards uses `vgpu@0.3.1`, declared by its registry metadata. FluxLines and GradientWaves declare no external dependencies. The project installs `vgpu` at the application root so AeroShards can be bundled by the production build.

React Bits is licensed for use as part of an application, website, or product. The Commons Clause prohibits selling, sublicensing, or redistributing these components themselves. This project includes the required upstream notice and uses the sources only as part of the workbench application.
