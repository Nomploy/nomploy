import http from "node:http";
import {
	createDefaultMiddlewares,
	createDefaultServerTraefikConfig,
	createDefaultTraefikConfig,
	IS_CLOUD,
	initCancelDeployments,
	initCronJobs,
	initEnterpriseBackupCronJobs,
	initSchedules,
	initVolumeBackupsCronJobs,
	sendNomployRestartNotifications,
	setupDirectories,
} from "@nomploy/server";
import { waitForDatabase } from "@nomploy/server/db";
import { config } from "dotenv";
import next from "next";
import { NOMPLOY_VERSION } from "./nomploy-version";
import { setupDockerContainerLogsWebSocketServer } from "./wss/docker-container-logs";
import { setupDockerContainerTerminalWebSocketServer } from "./wss/docker-container-terminal";
import { setupDockerStatsMonitoringSocketServer } from "./wss/docker-stats";
import { setupDrawerLogsWebSocketServer } from "./wss/drawer-logs";
import { setupDeploymentLogsWebSocketServer } from "./wss/listen-deployment";
import { setupNomadTerminalWebSocketServer } from "./wss/nomad-terminal";
import { setupTerminalWebSocketServer } from "./wss/terminal";

config({ path: ".env" });
// Prefer NOMAD_PORT_http — Nomad auto-injects it when the panel job declares a
// dynamic `port "http"` (zero-downtime/canary mode), so two panels can bind
// different ports during a rolling swap. Falls back to PORT (host-static mode) /
// 3000. Reading the injected var directly avoids the unreliable ${NOMAD_PORT_http}
// env-stanza interpolation in host networking.
const PORT = Number.parseInt(
	process.env.NOMAD_PORT_http || process.env.PORT || "3000",
	10,
);
const HOST = process.env.HOST || "0.0.0.0";
const dev = process.env.NODE_ENV !== "production";

// Initialize critical directories and Traefik config BEFORE Next.js starts
// This prevents race conditions with the install script
if (process.env.NODE_ENV === "production" && !IS_CLOUD) {
	setupDirectories();
	createDefaultTraefikConfig();
	createDefaultServerTraefikConfig();
	console.log("✅ initialization complete");
}

const app = next({ dev, turbopack: process.env.TURBOPACK === "1" });
const handle = app.getRequestHandler();
void (async () => {
	// Wait out a transient DB blip BEFORE Next.js boots — app.prepare() triggers
	// better-auth DB calls, and an unhandled CONNECT_TIMEOUT there exits the
	// process (a rolling deploy or raft blip would otherwise fail the new alloc).
	if (process.env.NODE_ENV === "production" && !IS_CLOUD) {
		await waitForDatabase();
	}
	try {
		await app.prepare();
		console.log("Running NomployVersion: ", NOMPLOY_VERSION);
		const server = http.createServer((req, res) => {
			handle(req, res);
		});

		// WEBSOCKET
		setupDrawerLogsWebSocketServer(server);
		setupDeploymentLogsWebSocketServer(server);
		setupDockerContainerLogsWebSocketServer(server);
		setupDockerContainerTerminalWebSocketServer(server);
		setupNomadTerminalWebSocketServer(server);
		setupTerminalWebSocketServer(server);
		if (!IS_CLOUD) {
			setupDockerStatsMonitoringSocketServer(server);
		}

		server.listen(PORT, HOST);
		console.log(`Server Started on: http://${HOST}:${PORT}`);
		if (process.env.NODE_ENV === "production" && !IS_CLOUD) {
			createDefaultMiddlewares();
			// No docker overlay network on Nomad — services use the WireGuard overlay
			// + Consul; creating an "overlay" network here needs Swarm and 403s.

			// Background SINGLETONS (cron backups/schedules, the autoscaler, cluster
			// health monitor, scheduled scaling) must run on exactly ONE panel. Gate
			// them behind a Postgres advisory-lock leader election so a rolling/canary
			// update — where a new panel briefly overlaps the old — never double-runs
			// them. With count=1 the lock is always free, so this is a no-op today;
			// the non-leader serves HTTP and inherits the loops when the old panel
			// exits (releasing the lock). HTTP serving + the deployment worker below
			// run on every instance regardless.
			const { runAsLeader } = await import("@nomploy/server/setup/leader");
			await runAsLeader(
				async () => {
					console.log("✅ Control-plane leader — starting background loops");
					await initCronJobs();
					await initSchedules();
					await initCancelDeployments();
					await initVolumeBackupsCronJobs();
					await sendNomployRestartNotifications();
					// Phase C: cluster autoscaler loop (reconciles orgs that enabled it).
					const { startAutoscalerLoop } = await import(
						"@nomploy/server/setup/autoscale/reconcile"
					);
					startAutoscalerLoop(60);
					// Scheduled scaling actions (cron → set a group's desired count).
					const { initAutoscalingSchedules } = await import(
						"@nomploy/server/setup/autoscale/schedule"
					);
					await initAutoscalingSchedules();
					// Metrics sampler (rolling per-service usage-vs-reserved history) +
					// daily utilization/scaling suggestions digest.
					const { startMetricsSampler } = await import(
						"@nomploy/server/setup/metrics/sampler"
					);
					startMetricsSampler(300);
					const { startScalingDigestLoop } = await import(
						"@nomploy/server/setup/metrics/digest"
					);
					startScalingDigestLoop();
					// Weekly cost report (run-rate, MTD spend, projection vs budget,
					// top projects + available savings) to cluster-alert channels.
					const { startCostDigestLoop } = await import(
						"@nomploy/server/setup/cost-digest"
					);
					startCostDigestLoop();
					// Cluster health monitor (node down / raft leader → cluster alerts).
					const { startClusterHealthLoop } = await import(
						"@nomploy/server/setup/monitoring/cluster-health"
					);
					startClusterHealthLoop(60);
					// LoadBalancer DNS health-prune: keep the LB hostname's A records
					// equal to the healthy pool nodes' public IPs (orgs that enabled it).
					const {
						startLoadBalancerDnsLoop,
						startLoadBalancerMetricsSampler,
						startLoadBalancerCertSyncLoop,
					} = await import("@nomploy/server/setup/loadbalancer-dns");
					startLoadBalancerDnsLoop(30);
					// Sample the pool's Traefik metrics into a rolling series for graphs.
					startLoadBalancerMetricsSampler(60);
					// Re-seed issued/renewed certs from the hub into the pool's shared KV
					// store every 1 min (change-aware + KV-presence-aware, so it's a
					// no-op when unchanged and self-heals a KV wiped by a Consul restart)
					// — a freshly-issued cert reaches the pool within ~1 min, and it runs
					// once immediately on start.
					startLoadBalancerCertSyncLoop(1);
					// Self-heal DNS-01: older recreate paths (CrowdSec toggle, Traefik
					// upgrade) dropped the DNS provider creds from the hub Traefik's env,
					// silently stalling every DNS-01 renewal. Restore them on start.
					const { ensureTraefikDnsEnv } = await import(
						"@nomploy/server/services/settings"
					);
					void ensureTraefikDnsEnv().catch((e) =>
						console.error("ensureTraefikDnsEnv:", e),
					);
					// Post-roll image cleanup: each panel release is a ~1.5-2 GB image and
					// old ones linger until the nightly cleanup — several releases in a
					// day filled the hub disk and blocked the next pull. Once this panel
					// holds leadership the previous panel container is gone, so prune
					// images no container uses (same as "Clean Unused Images"; volumes
					// are never touched). Delayed so the old alloc is fully removed.
					setTimeout(() => {
						void import("@nomploy/server/utils/docker/utils")
							.then(({ cleanupImages }) => cleanupImages())
							.then(() => console.log("🧹 Post-roll: pruned unused images"))
							.catch((e) => console.error("post-roll image prune:", e));
					}, 3 * 60_000);
					// Evaluate user-defined metric alert rules and notify on transitions.
					const { startAlertLoop } = await import(
						"@nomploy/server/services/alerts"
					);
					startAlertLoop(60);
					// Keep Uptime Kuma monitors in sync with pointed LB domains
					// (self-healing reconcile; a no-op for orgs without it enabled).
					const { startUptimeKumaSyncLoop } = await import(
						"@nomploy/server/services/uptime-kuma"
					);
					startUptimeKumaSyncLoop(2);
					// Sample cost into a rolling history (powers the Metrics dashboard
					// charts + the cost alert rules, which read the latest sample).
					const { startCostSampler } = await import(
						"@nomploy/server/services/cost"
					);
					startCostSampler(300);
					// Ensure the OTel Collector job is running when observability is
					// enabled — self-heals after a panel roll / node loss (the job is
					// only otherwise (re)deployed on a saveObservability).
					const { getOtelConfig, deployOtelCollector, deployLogAgent } =
						await import("@nomploy/server/setup/otel-collector");
					const otelCfg = getOtelConfig();
					if (otelCfg.enabled) {
						deployOtelCollector().catch((err) =>
							console.error("otel collector boot ensure:", err),
						);
						if (otelCfg.shipServiceLogs) {
							deployLogAgent().catch((err) =>
								console.error("otel log agent boot ensure:", err),
							);
						}
					}
					// Ensure the CrowdSec detector is running when enabled — same
					// self-heal rationale as the OTel collector above.
					const { getCrowdsecConfig, deployCrowdsec, startCrowdsecBanSampler } =
						await import("@nomploy/server/setup/crowdsec");
					if (getCrowdsecConfig().enabled) {
						deployCrowdsec().catch((err) =>
							console.error("crowdsec boot ensure:", err),
						);
					}
					// Sample the active-ban count into a rolling series for the Security
					// chart + active-bans alert (the tick itself no-ops when disabled).
					startCrowdsecBanSampler(60);
					// Auto-idle: sleep scale-to-zero services past their idle window.
					// Only acts when the activator is enabled (the wake path). Composes
					// sleep through the deploy queue (the loop lives in the server pkg,
					// the queue here), so we inject the compose sleeper.
					const { startAutoSleepLoop } = await import(
						"@nomploy/server/setup/autosleep"
					);
					const { updateCompose, findComposeById } = await import(
						"@nomploy/server"
					);
					const { myQueue } = await import("./queues/queueSetup");
					startAutoSleepLoop(async (composeId: string) => {
						const compose = await findComposeById(composeId);
						await updateCompose(composeId, {
							isSleeping: true,
							sleepingSince: new Date().toISOString(),
						});
						await myQueue.add(
							"deployments",
							{
								composeId,
								titleLog: "Auto-sleep (idle)",
								type: "redeploy",
								applicationType: "compose",
								descriptionLog: "",
								server: !!compose.serverId,
							},
							{ removeOnComplete: true, removeOnFail: true },
						);
					}, 60);
				},
				{
					onWait: () =>
						console.log(
							"⏳ Another panel holds control-plane leadership; serving HTTP only (will take over the loops if it exits)",
						),
				},
			);
		}
		await initEnterpriseBackupCronJobs();

		if (!IS_CLOUD) {
			console.log("Starting Deployment Worker");
			const { deploymentWorker } = await import("./queues/deployments-queue");
			await deploymentWorker.run();
		}
	} catch (e) {
		console.error("Main Server Error", e);
	}
})();
