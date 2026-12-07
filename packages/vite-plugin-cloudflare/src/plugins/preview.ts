import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { prepareContainerImagesForCfConfig } from "@cloudflare/containers-shared";
import { removeDir, removeDirSync } from "@cloudflare/workers-utils";
import { getDockerPath } from "@cloudflare/workers-utils/docker-path";
import { buildPublicUrl } from "miniflare";
import colors from "picocolors";
import { assertIsPreview } from "../context";
import { getPreviewMiniflareOptions } from "../miniflare-options";
import { createRequestHandler } from "../request-handler";
import { handleWebSocket } from "../websockets";
import type { PluginContext, PreviewPluginContext } from "../context";
import type * as vite from "vite";

/** Configure the Cloudflare runtime for Vite preview. */
export async function configurePreviewServer(
	ctx: PluginContext,
	vitePreviewServer: vite.PreviewServer
) {
	assertIsPreview(ctx);

	const isolatedResourcePersistencePath =
		await createIsolatedResourcePersistencePath(ctx);

	// Ensure Miniflare is disposed when the preview server is closed during prerendering
	const closePreviewServer = vitePreviewServer.close.bind(vitePreviewServer);
	vitePreviewServer.close = async () => {
		await Promise.all([ctx.disposeMiniflare(), closePreviewServer()]);
		await isolatedResourcePersistencePath?.remove();
	};

	const { miniflareOptions, containerOptions } =
		await getPreviewMiniflareOptions(
			ctx,
			vitePreviewServer,
			isolatedResourcePersistencePath?.path
		);
	await ctx.startOrUpdateMiniflare(miniflareOptions);

	if (containerOptions !== undefined) {
		vitePreviewServer.config.logger.info(
			colors.dim(colors.yellow("∷ Preparing Containers for local preview...\n"))
		);
		// Local application images were prepared by the build and are
		// referenced directly from Build Output. Remote references are pulled
		// here so managed registry authentication can be applied. The
		// Miniflare Container sidecar is always prepared as well.
		await prepareContainerImagesForCfConfig({
			dockerPath: getDockerPath(),
			containerOptions,
			settings: ctx.resolvedPluginConfig.settings,
			logger: vitePreviewServer.config.logger,
		});
	}

	// Once the HTTP server is listening, update Miniflare's publicUrl with
	// the actual address. This ensures "Cloudflare Stream" preview URLs always reflect
	// the real server URL — even if Vite bumped the port.
	if (vitePreviewServer.httpServer) {
		vitePreviewServer.httpServer.on("listening", () => {
			const addr = vitePreviewServer.httpServer?.address();
			if (typeof addr === "object" && addr !== null) {
				const serverConfig = vitePreviewServer.config.preview;
				ctx.miniflare.publicUrl = buildPublicUrl({
					hostname:
						typeof serverConfig.host === "string"
							? serverConfig.host
							: undefined,
					port: addr.port,
					secure: !!serverConfig.https,
				});
			}
		});
	}
	handleWebSocket(vitePreviewServer.httpServer, ctx.miniflare);

	// In preview mode we put our middleware at the front of the chain so that all assets are handled in Miniflare
	vitePreviewServer.middlewares.use(
		createRequestHandler((request) => {
			return ctx.miniflare.dispatchFetch(request, { redirect: "manual" });
		})
	);
}

/**
 * Preview servers sharing storage each need their own directory for the
 * resources that cannot be shared.
 */
async function createIsolatedResourcePersistencePath(
	ctx: PreviewPluginContext
): Promise<{ path: string; remove: () => Promise<void> } | undefined> {
	const { experimental, persistState } = ctx.resolvedPluginConfig;
	if (!experimental.sharedPreviewStorage || persistState === false) {
		return;
	}

	const isolatedPath = await fsp.mkdtemp(
		path.join(os.tmpdir(), "vite-plugin-cloudflare-")
	);
	// Also remove the directory when the process exits without closing the
	// server, for example when Miniflare handles Ctrl+C
	const removeOnExit = () => removeDirSync(isolatedPath);
	process.on("exit", removeOnExit);

	return {
		path: isolatedPath,
		async remove() {
			process.off("exit", removeOnExit);
			await removeDir(isolatedPath);
		},
	};
}
