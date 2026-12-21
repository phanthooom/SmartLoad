import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 3002,
    // Dev server listens on localhost only. To test from a phone on the same Wi-Fi,
    // run `npm run dev -- --host` for that session.
  },
});
