// Single source of truth for the API origin the browser talks to.
// NEXT_PUBLIC_* is inlined at build time, so this must be set on the web
// service before `next build` runs (see README "Deploying the web app").
export const API_BASE = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://127.0.0.1:4300';
