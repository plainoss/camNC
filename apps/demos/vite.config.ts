import tailwindcss from '@tailwindcss/vite';
import { TanStackRouterVite } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { opencvStaticPlugin } from '@wbcnc/load-opencv/vite';
import { defineConfig, PluginOption } from 'vite';
// import { viteSingleFile } from 'vite-plugin-singlefile';
// import { nodePolyfills } from 'vite-plugin-node-polyfills';
import tsconfigPaths from 'vite-tsconfig-paths';

const ReactCompilerConfig = {
  target: '19',
};
// https://vitejs.dev/config/
export default defineConfig(() => {
  const plugins: PluginOption[] = [
    opencvStaticPlugin(),
    TanStackRouterVite({ target: 'react', autoCodeSplitting: true }),
    react({
      babel: {
        plugins: [['babel-plugin-react-compiler', ReactCompilerConfig]],
      },
    }),
    tsconfigPaths(),
    tailwindcss(),
    // nodePolyfills(),
  ];
  // if (command !== 'serve') plugins.push(viteSingleFile());
  return {
    build: {
      // needed for next-qrcode
      commonjsOptions: { transformMixedEsModules: true },
    },
    plugins,
    server: {
      // Allow testing on phones via any ngrok tunnel.
      allowedHosts: ['localhost', '.ngrok-free.app'],
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
    },
  };
});
