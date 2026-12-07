import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeDir } from "@cloudflare/workers-utils";
import { buildPublicUrl, Request as MiniflareRequest } from "miniflare";
import colors from "picocolors";
import { getDockerPath, prepareContainerImagesForVite } from "../containers";
import { assertIsPreview } from "../context";
import { getPreviewMiniflareOptions } from "../miniflare-options";
import { createPlugin, createRequestHandler } from "../utils";
import { handleWebSocket } from "../websockets";
import { rewriteLegacyMiniflarePath } from "./trigger-handlers";

/**
 * Plugin to provide core preview functionality
 */
export const previewPlugin = createPlugin("preview", (ctx) => {
	return {
		async configurePreviewServer(vitePreviewServer) {
			assertIsPreview(ctx);

			const dockerPath = getDockerPath();
			const { experimental, persistState } = ctx.resolvedPluginConfig;
			// Preview servers sharing storage each need their own directory for the
			// resources that cannot be shared
			const isolatedResourcePersistencePath =
				experimental.sharedPreviewStorage && persistState !== false
					? await fsp.mkdtemp(path.join(os.tmpdir(), "vite-plugin-cloudflare-"))
					: undefined;

			// Ensure Miniflare is disposed when the preview server is closed during prerendering
			const closePreviewServer =
				vitePreviewServer.close.bind(vitePreviewServer);
			vitePreviewServer.close = async () => {
				await Promise.all([ctx.disposeMiniflare(), closePreviewServer()]);
				if (isolatedResourcePersistencePath !== undefined) {
					await removeDir(isolatedResourcePersistencePath);
				}
			};

			const { miniflareOptions, containerOptionsByWorker } =
				await getPreviewMiniflareOptions(
					ctx,
					vitePreviewServer,
					isolatedResourcePersistencePath
				);

			await ctx.startOrUpdateMiniflare(miniflareOptions);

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

			if (containerOptionsByWorker.size) {
				vitePreviewServer.config.logger.info(
					colors.dim(
						colors.yellow("∷ Building container images for local preview...\n")
					)
				);

				await prepareContainerImagesForVite({
					dockerPath,
					containerOptionsByWorker,
					logger: vitePreviewServer.config.logger,
					viteConfigFile: vitePreviewServer.config.configFile,
				});

				vitePreviewServer.config.logger.info(
					colors.dim(colors.yellow("\n⚡️ Containers successfully built.\n"))
				);
			}

			handleWebSocket(vitePreviewServer.httpServer, ctx.miniflare);

			// In preview mode we put our middleware at the front of the chain so that all assets are handled in Miniflare
			vitePreviewServer.middlewares.use(
				createRequestHandler((request) => {
					const url = new URL(request.url);
					const rewritten = rewriteLegacyMiniflarePath(url.pathname);
					if (rewritten !== url.pathname) {
						url.pathname = rewritten;
						request = new MiniflareRequest(url, request);
					}
					return ctx.miniflare.dispatchFetch(request, { redirect: "manual" });
				})
			);
		},
	};
});
