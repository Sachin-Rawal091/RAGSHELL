import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

export default defineConfig({
  plugins: [react()],
  base: "/",
  root: path.resolve(__dirname),
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("@xyflow")) return "vendor-xyflow";
          if (id.includes("lucide-react")) return "vendor-icons";
          if (id.includes("echarts") || id.includes("zrender")) return "vendor-echarts";
          if (
            id.includes("/react-dom/") ||
            id.includes("\\react-dom\\") ||
            id.includes("/react/") ||
            id.includes("\\react\\") ||
            id.includes("/scheduler/") ||
            id.includes("\\scheduler\\")
          ) {
            return "vendor-react";
          }
          return "vendor";
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
  },
});

