import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { removeDirSync } from "@cloudflare/workers-utils";
import { Miniflare } from "miniflare";
import { createBuilder, preview } from "vite";
import { afterEach, describe, test, vi } from "vitest";
import { cloudflare } from "../index";

vi.mock("@cloudflare/workers-utils", async (importOriginal) => ({
	...(await importOriginal<typeof import("@cloudflare/workers-utils")>()),
	fetchLatestNpmVersion: vi.fn().mockResolvedValue({ status: "failed" }),
}));

const fixturesPath = fileURLToPath(new URL("./fixtures", import.meta.url));
const sharedPreviewStorageFixturePath = path.join(
	fixturesPath,
	"shared-preview-storage"
);

describe("preview server", () => {
	afterEach(() => {
		vi.resetAllMocks();
	});

	test("disposes Miniflare when preview server is closed", async ({
		expect,
	}) => {
		const disposeSpy = vi.spyOn(Miniflare.prototype, "dispose");
		const builder = await createBuilder({
			root: fixturesPath,
			logLevel: "silent",
			plugins: [cloudflare({ inspectorPort: false, persistState: false })],
		});

		// Build the worker
		await builder.buildApp();

		// Start a preview server
		const previewServer = await preview({
			root: fixturesPath,
			logLevel: "silent",
			preview: { port: 0 },
			plugins: [cloudflare({ inspectorPort: false, persistState: false })],
		});

		expect(disposeSpy).not.toHaveBeenCalled();
		await previewServer.close();
		expect(disposeSpy).toHaveBeenCalled();
	});

	test("preview servers in the same process each use their own Miniflare instance", async ({
		expect,
	}) => {
		const builder = await createBuilder({
			root: fixturesPath,
			logLevel: "silent",
			plugins: [cloudflare({ inspectorPort: false, persistState: false })],
		});
		await builder.buildApp();

		const startPreviewServer = () =>
			preview({
				root: fixturesPath,
				logLevel: "silent",
				preview: { port: 0 },
				plugins: [cloudflare({ inspectorPort: false, persistState: false })],
			});
		const firstServer = await startPreviewServer();
		const secondServer = await startPreviewServer();
		const closeFirstServer = onceAsync(() => firstServer.close());

		try {
			const firstUrl = firstServer.resolvedUrls?.local[0];
			const secondUrl = secondServer.resolvedUrls?.local[0];
			assert(firstUrl && secondUrl, "Expected the server URLs to be defined");

			expect(await (await fetch(firstUrl)).text()).toBe("Hello World!");
			expect(await (await fetch(secondUrl)).text()).toBe("Hello World!");

			// Closing one server must not dispose the runtime of the other
			await closeFirstServer();
			expect(await (await fetch(secondUrl)).text()).toBe("Hello World!");
		} finally {
			await Promise.all([closeFirstServer(), secondServer.close()]);
		}
	});

	test("preview servers share local storage with `experimental.sharedPreviewStorage`", async ({
		expect,
		onTestFinished,
	}) => {
		const persistPath = fs.mkdtempSync(
			path.join(os.tmpdir(), "shared-preview-storage-")
		);
		onTestFinished(() => removeDirSync(persistPath));
		const pluginOptions = {
			inspectorPort: false,
			persistState: { path: persistPath },
			experimental: { sharedPreviewStorage: true },
		} as const;

		const builder = await createBuilder({
			root: sharedPreviewStorageFixturePath,
			logLevel: "silent",
			plugins: [cloudflare(pluginOptions)],
		});
		await builder.buildApp();

		const listIsolatedPaths = () =>
			fs
				.readdirSync(os.tmpdir())
				.filter((name) => name.startsWith("vite-plugin-cloudflare-"));
		const existingIsolatedPaths = new Set(listIsolatedPaths());
		const listNewIsolatedPaths = () =>
			listIsolatedPaths().filter((name) => !existingIsolatedPaths.has(name));
		const startPreviewServer = () =>
			preview({
				root: sharedPreviewStorageFixturePath,
				logLevel: "silent",
				preview: { port: 0 },
				plugins: [cloudflare(pluginOptions)],
			});
		const firstServer = await startPreviewServer();
		const secondServer = await startPreviewServer();

		try {
			const firstUrl = firstServer.resolvedUrls?.local[0];
			const secondUrl = secondServer.resolvedUrls?.local[0];
			assert(firstUrl && secondUrl, "Expected the server URLs to be defined");

			await fetch(firstUrl, { method: "PUT", body: "shared value" });
			expect(await (await fetch(secondUrl)).text()).toBe("shared value");

			// Each server keeps unshareable resources in its own directory
			expect(listNewIsolatedPaths()).toHaveLength(2);
		} finally {
			await Promise.all([firstServer.close(), secondServer.close()]);
		}
		expect(listNewIsolatedPaths()).toHaveLength(0);
	});
});

function onceAsync(fn: () => Promise<void>): () => Promise<void> {
	let promise: Promise<void> | undefined;
	return () => (promise ??= fn());
}
