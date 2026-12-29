import type { StorybookConfig } from "@storybook/react-vite";

export default {
  framework: "@storybook/react-vite",
  stories: ["../*.stories.tsx"],
  core: { disableTelemetry: true },
  viteFinal(config) {
    // Client components and the preview renderer must use the same React instance.
    config.resolve = { ...config.resolve, dedupe: ["react", "react-dom"] };
    return config;
  },
} satisfies StorybookConfig;
