import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** @type {import("prettier").Config} */
const config = {
  plugins: [
    require.resolve('prettier-plugin-astro'),
    require.resolve('prettier-plugin-tailwindcss'), // MUST come last
  ],
  overrides: [
    {
      files: '*.astro',
      options: {
        parser: 'astro',
      },
    },
  ],
};

export default config;
