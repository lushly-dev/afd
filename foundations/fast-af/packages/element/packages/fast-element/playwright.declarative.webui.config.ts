import { defineConfig, devices } from "@playwright/test";

process.env.FAST_WEBUI_INTEGRATION = "true";

export default defineConfig({
    testDir: "./test/declarative/fixtures",
    testMatch: "**/*.spec.ts",
    retries: 3,
    projects: [
        {
            name: "chromium",
            use: { ...devices["Desktop Chrome"] },
        },
    ],
    webServer: {
        command: "pnpm run test-server:declarative:webui",
        // Not Vite's default port, and never a server that is already there: another
        // project's pages would fail these tests without saying why.
        port: 15174,
        reuseExistingServer: false,
    },
});
