import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
    testDir: ".",
    testMatch: "**/*.pw.spec.ts",
    maxFailures: process.env.CI ? 1 : 0,
    retries: 3,
    projects: [
        {
            name: "chromium",
            use: { ...devices["Desktop Chrome"] },
        },
        {
            name: "firefox",
            use: { ...devices["Desktop Firefox"] },
        },
        {
            name: "webkit",
            use: { ...devices["Desktop Safari"] },
        },
    ],
    webServer: {
        command: "pnpm run test-server",
        // Not Vite's default port, and never a server that is already there: another
        // project's pages would fail these tests without saying why.
        port: 15173,
        reuseExistingServer: false,
    },
});
