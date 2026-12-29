# Lenslet Frontend

React + Vite frontend for Lenslet browse and ranking mode.

## Structure

- `src/app/` owns the app shell, mode switching, presence wiring, and layout state.
- `src/features/` contains browse, inspector, metrics, compare, and ranking feature slices.
- `src/api/` contains the browser API client, SSE handling, and request-budget logic.
- `src/shared/` and `src/theme/` hold reusable UI primitives, hooks, and theme/storage helpers.

## Development

```bash
npm ci --ignore-scripts
npm run dev
```

Leave `VITE_API_BASE` unset to use Vite’s local proxy. See [Frontend Development](../DEVELOPMENT.md#frontend-development) for backend ports and write access.

## Build

```bash
npm run build
cp -r dist/* ../src/lenslet/frontend/
```

`src/lenslet/frontend/` is the packaged static bundle served by the Python app.
