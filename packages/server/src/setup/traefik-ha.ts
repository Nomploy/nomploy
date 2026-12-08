import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { paths } from "../constants";
import { DNS01_PROVIDERS } from "../services/settings";
import { encodeBase64 } from "../utils/docker/utils";
import { execAsync } from "../utils/process/execAsync";
import {
	type AcmeFile,
	analyzeAcme,
	daysLeftOf,
	extractRuleHosts,
	hostIsLive,
	isStaleCert,
	RENEWAL_WINDOW_DAYS,
	removeAcmeCerts,
} from "./acme-certs";
import { getCrowdsecBouncer } from "./crowdsec";
import { getOtelConfig } from "./otel-collector";
import { getTraefikVersion } from "./traefik-setup";

const JOB_NAME = "nomploy-traefik-ha";
const CONSUL_ADDR = "http://127.0.0.1:8500";

// Every cert-resolver name a catalog router's `tls.certresolver=…` tag can carry.
// The hub issues with these (base HTTP-01 `letsencrypt`, the `letsencrypt-dns`
// fallback, and one `letsencrypt-<provider>` per DNS-01 provider); the pool only
// SERVES the resulting certs from Consul KV. But Traefik logs
// `Router uses a nonexistent certificate resolver` for any referenced resolver it
// doesn't define, so the pool defines all of them as DORMANT stubs (see
// generateTraefikHaJob) — they exist for tag validation and never issue, because a
// valid cert for the domain is already present in the KV-served set.
const POOL_CERT_RESOLVERS = [
	"letsencrypt",
	"letsencrypt-dns",
	...Object.keys(DNS01_PROVIDERS).map((p) => `letsencrypt-${p}`),
];
// Traefik's own consul KV provider (rootKey "traefik") reads the shared TLS certs
// straight from here, using the token in its config — NOT via Nomad's template
// `key` integration (that uses a different, KV-less Consul token and 403s). Certs
// live as a Traefik dynamic-config subtree: traefik/tls/certificates/<i>/certFile.
const KV_CERTS_PREFIX = "traefik/tls/certificates";

const consulToken = (): string => process.env.CONSUL_TOKEN ?? "";

/**
 * The ACME contact email for the LB nodes' dormant cert resolvers (see
 * POOL_CERT_RESOLVERS). The resolvers only have to *exist* so the catalog
 * routers' `tls.certresolver=…` tags validate — certs are served from the KV
 * store, so they stay dormant.
 * Mirror the hub's email when we can read it; fall back to a sane default.
 */
const resolveAcmeEmail = (): string => {
	try {
		const mainTraefik = path.join(paths().MAIN_TRAEFIK_PATH, "traefik.yml");
		if (existsSync(mainTraefik)) {
			const m = readFileSync(mainTraefik, "utf8").match(
				/email:\s*["']?([^\s"']+@[^\s"']+)["']?/,
			);
			if (m?.[1]) return m[1];
		}
	} catch {
		// fall through to default
	}
	return "admin@localhost";
};

/**
 * A Nomad `system` job that runs one Traefik per node tagged `meta.nomploy_lb =
 * "true"` — the HA "LoadBalancer" ingress pool. The hub is deliberately excluded
 * (it runs the standalone `nomploy-traefik`) so this never clashes on :80/:443
 * there.
 *
 * Providers:
 *  - `consulCatalog` — routing, discovered from the local Consul catalog.
 *  - `consul` (KV, rootKey "traefik") — shared TLS certs, seeded from the hub's
 *    acme.json. Traefik reads these with the token in its config (works), so we
 *    avoid Nomad's template `key` integration entirely (that uses a different
 *    Consul token that lacks KV read → 403, killing the task).
 *  - `file` — the `redirect-to-https` middleware, rendered as a *static* template
 *    (no consul lookup). Required because the panel's router pins the middleware
 *    to `redirect-to-https@file`.
 *
 * A dormant resolver is defined for every name a router tag may reference (base
 * `letsencrypt` plus the hub's DNS-01 resolvers — see POOL_CERT_RESOLVERS) so
 * catalog routers validate; with certs pre-seeded in the KV store none issues.
 * Everything renders into the task dir (auto-mounted at /local) — no host bind.
 */
export const generateTraefikHaJob = (opts: {
	consulToken?: string;
	email?: string;
	/** When set, pool access logs ship as structured OTLP (Traefik v3.3+ native)
	 * to this backend instead of JSON on stdout. `endpoint` is host:port (no
	 * scheme — gRPC); `insecure` disables TLS for a plaintext backend. */
	lbLogs?: {
		endpoint: string;
		headers: Record<string, string>;
		insecure: boolean;
	};
	/** When set, enforce the CrowdSec bouncer plugin globally on web+websecure
	 * (stream mode). `trustedIPs` bypass the bouncer (anti-lockout: WG subnet +
	 * allowlist). Null/omitted → no plugin, no middleware (detection-only). */
	crowdsec?: {
		lapiHost: string;
		lapiKey: string;
		trustedIPs: string[];
		pluginModule: string;
		pluginVersion: string;
		perService: boolean;
		enforce: boolean;
	};
}): string => {
	const token = opts.consulToken ?? "";
	const email = opts.email ?? "admin@localhost";
	// OTLP access logs (opt-in). `experimental.otlpLogs` unlocks it; the accessLog
	// then goes to OTLP gRPC instead of stdout JSON (so it isn't also captured as a
	// service-log line). Off → keep the stdout JSON access log.
	const lb = opts.lbLogs;
	const cs = opts.crowdsec;
	// experimental: merge otlpLogs (LB logs) and the CrowdSec bouncer plugin into
	// one block — Traefik only accepts a single `experimental:` key.
	const expLines: string[] = [];
	if (lb) expLines.push("  otlpLogs: true");
	if (cs)
		expLines.push(
			`  plugins:\n    crowdsec:\n      moduleName: ${JSON.stringify(
				cs.pluginModule,
			)}\n      version: ${JSON.stringify(cs.pluginVersion)}`,
		);
	const experimentalBlock =
		expLines.length > 0 ? `experimental:\n${expLines.join("\n")}\n` : "";
	// Attach the bouncer globally on web+websecure — ONLY in global mode. In
	// per-service mode the bouncer is attached per-router via each service's Consul
	// tag (see generateConsulTags), so the entrypoints stay clean.
	const entrypointMw =
		cs && !cs.perService
			? "\n    http:\n      middlewares:\n        - crowdsec@file"
			: "";
	// The bouncer middleware definition (file provider) — appended to dynamic.yml.
	// Defined whenever `cs` is present; `enabled` follows enforce so per-service mode
	// can keep it defined as a pass-through while enforcement is off.
	const crowdsecMiddleware = cs
		? `\n    crowdsec:
      plugin:
        crowdsec:
          enabled: ${cs.enforce}
          crowdsecMode: stream
          crowdsecLapiScheme: http
          crowdsecLapiHost: ${JSON.stringify(cs.lapiHost)}
          crowdsecLapiKey: ${JSON.stringify(cs.lapiKey)}
          clientTrustedIPs:
${cs.trustedIPs.map((ip) => `            - ${JSON.stringify(ip)}`).join("\n")}`
		: "";
	// Dormant resolver stubs — one per name a router tag may reference — so Traefik
	// doesn't log "nonexistent certificate resolver" for the hub's DNS-01 resolvers
	// (letsencrypt-dns / letsencrypt-<provider>). They point at an unreachable CA:
	// in practice the pool DID try to issue (HTTP-01, which can't work behind the
	// pool) whenever it briefly saw no KV cert for a domain, failing against Let's
	// Encrypt and eating rate limits. Only the hub issues; the pool just serves KV.
	const certResolversBlock = POOL_CERT_RESOLVERS.map(
		(name) => `  ${name}:
    acme:
      email: "${email}"
      caServer: "https://127.0.0.1:9/dormant"
      storage: "/local/acme.json"
      httpChallenge:
        entryPoint: web`,
	).join("\n");
	const accessLogBlock = lb
		? `accessLog:
  otlp:
    grpc:
      endpoint: ${JSON.stringify(lb.endpoint)}
${lb.insecure ? "      insecure: true\n" : ""}      headers:
${Object.entries(lb.headers)
	.map(([k, v]) => `        ${JSON.stringify(k)}: ${JSON.stringify(v)}`)
	.join("\n")}`
		: "accessLog:\n  format: json";
	return `job "${JOB_NAME}" {
  datacenters = ["dc1"]
  type        = "system"

  constraint {
    attribute = "\${meta.nomploy_lb}"
    value     = "true"
  }

  # Roll one LB node at a time with a brief stagger. System jobs don't create
  # deployments, so auto_revert/health-gating don't apply — this just limits the
  # blast radius of a bad config (e.g. a CrowdSec plugin that fails to load) to a
  # single node at a time instead of all LB nodes at once. Recovery is to toggle
  # enforcement off (the panel runs on the hub Traefik, independent of this pool).
  update {
    max_parallel = 1
    stagger      = "15s"
  }

  group "traefik" {
    network {
      mode = "host"
    }

    task "traefik" {
      driver = "docker"

      config {
        image        = "traefik:v${getTraefikVersion()}"
        network_mode = "host"
        args         = ["--configFile=/local/traefik.yml"]
      }

      template {
        destination = "local/traefik.yml"
        change_mode = "restart"
        data        = <<EOH
${experimentalBlock}entryPoints:
  web:
    address: ":80"${entrypointMw}
  websecure:
    address: ":443"${entrypointMw}
  metrics:
    address: ":8082"
metrics:
  prometheus:
    entryPoint: metrics
    addEntryPointsLabels: true
    addServicesLabels: true
providers:
  consulCatalog:
    endpoint:
      address: "http://127.0.0.1:8500"
      token: "${token}"
    exposedByDefault: false
    prefix: traefik
    refreshInterval: "5s"
  consul:
    endpoints:
      - "127.0.0.1:8500"
    token: "${token}"
    rootKey: "traefik"
  file:
    filename: "/local/dynamic.yml"
    watch: true
certificatesResolvers:
${certResolversBlock}
api:
  insecure: true
  dashboard: true
${accessLogBlock}
log:
  level: INFO
EOH
      }

      template {
        destination = "local/dynamic.yml"
        change_mode = "noop"
        data        = <<EOH
http:
  middlewares:
    redirect-to-https:
      redirectScheme:
        scheme: https
        permanent: true${crowdsecMiddleware}
EOH
      }

      resources {
        cpu    = 200
        memory = 256
      }
    }
  }
}
`;
};

const consulHeaders = (): Record<string, string> => {
	const token = consulToken();
	return token ? { "X-Consul-Token": token } : {};
};

const consulKvPut = async (key: string, value: string): Promise<void> => {
	const res = await fetch(`${CONSUL_ADDR}/v1/kv/${key}`, {
		method: "PUT",
		headers: consulHeaders(),
		body: value,
	});
	if (!res.ok) {
		throw new Error(`Consul KV PUT ${key} failed: HTTP ${res.status}`);
	}
};

const consulKvDeleteTree = async (prefix: string): Promise<void> => {
	const res = await fetch(`${CONSUL_ADDR}/v1/kv/${prefix}?recurse=true`, {
		method: "DELETE",
		headers: consulHeaders(),
	});
	if (!res.ok && res.status !== 404) {
		throw new Error(`Consul KV DELETE ${prefix} failed: HTTP ${res.status}`);
	}
};

/** Count keys under a KV prefix (0 when the prefix is absent). Used to detect KV
 * loss — e.g. a Consul restart (reboot recovery) that wipes the cert tree while
 * this process keeps its in-memory sync hash, which would otherwise leave the HA
 * pool certless forever. */
const consulKvKeyCount = async (prefix: string): Promise<number> => {
	const res = await fetch(`${CONSUL_ADDR}/v1/kv/${prefix}?keys`, {
		headers: consulHeaders(),
	});
	if (res.status === 404) return 0;
	if (!res.ok) {
		throw new Error(`Consul KV keys ${prefix} failed: HTTP ${res.status}`);
	}
	const keys = (await res.json()) as string[] | null;
	return Array.isArray(keys) ? keys.length : 0;
};

const acmeJsonPath = () => path.join(paths().MAIN_TRAEFIK_PATH, "acme.json");

const readAcmeFile = (): AcmeFile | null => {
	const acmePath = acmeJsonPath();
	if (!existsSync(acmePath)) return null;
	return JSON.parse(readFileSync(acmePath, "utf8")) as AcmeFile;
};

/** Indices currently present under traefik/tls/certificates/<i>/… */
const consulKvCertIndices = async (): Promise<number[]> => {
	const res = await fetch(`${CONSUL_ADDR}/v1/kv/${KV_CERTS_PREFIX}?keys`, {
		headers: consulHeaders(),
	});
	if (res.status === 404 || !res.ok) return [];
	const keys = ((await res.json()) as string[] | null) ?? [];
	const idx = new Set<number>();
	for (const k of keys) {
		const m = k.slice(KV_CERTS_PREFIX.length + 1).match(/^(\d+)\//);
		if (m?.[1]) idx.add(Number(m[1]));
	}
	return [...idx];
};

/** Decode every live cert from the hub's acme.json (base64 PEM per Traefik's
 * on-disk format) into inline PEM strings. Superseded duplicates (an older cert
 * for a domain that a newer resolver re-issued) are skipped so the pool never
 * serves the stale copy. */
const readAcmeCertificates = (): { cert: string; key: string }[] => {
	try {
		const acme = readAcmeFile();
		if (!acme) return [];
		return analyzeAcme(acme)
			.filter((c) => !c.superseded)
			.map((c) => ({
				cert: Buffer.from(c.certificate, "base64").toString("utf8"),
				key: Buffer.from(c.key, "base64").toString("utf8"),
			}));
	} catch (e) {
		console.error("traefik-ha: failed to read acme.json for cert sync:", e);
		return [];
	}
};

export type PoolCert = {
	domain: string;
	notAfter: string;
	daysLeft: number;
	/** acme.json section (cert resolver) the cert lives under. */
	resolver: string;
	/** A newer cert for the same domain exists under another resolver. */
	superseded: boolean;
};

/** Read the served certs' domain + expiry from the hub's acme.json (X.509). */
export const getPoolCertMeta = (): PoolCert[] => {
	try {
		const acme = readAcmeFile();
		if (!acme) return [];
		return analyzeAcme(acme)
			.filter((c) => c.notAfter)
			.map((c) => ({
				domain: c.domain,
				notAfter: (c.notAfter as Date).toISOString(),
				daysLeft: daysLeftOf(c),
				resolver: c.resolver,
				superseded: c.superseded,
			}))
			.sort((a, b) => a.daysLeft - b.daysLeft);
	} catch (e) {
		console.error("traefik-ha: failed to read acme.json for cert meta:", e);
		return [];
	}
};

/** Certs that actually matter for expiry alerts (stale duplicates excluded). */
export const getActivePoolCertMeta = (): PoolCert[] =>
	getPoolCertMeta().filter((c) => !c.superseded);

/**
 * Every host some live Traefik router routes: Host(`…`) rules in the Consul
 * catalog tags (all Nomad-run apps, packs, panel, registry) plus the hub's
 * file-provider dynamic config. Null when the catalog can't be read, so callers
 * never treat "unknown" as "unused".
 */
export const getLiveRouterHosts = async (): Promise<Set<string> | null> => {
	const hosts = new Set<string>();
	try {
		const res = await fetch(`${CONSUL_ADDR}/v1/catalog/services`, {
			headers: consulHeaders(),
		});
		if (!res.ok) return null;
		const services = (await res.json()) as Record<string, string[] | null>;
		for (const tags of Object.values(services ?? {})) {
			for (const h of extractRuleHosts((tags ?? []).join("\n"))) hosts.add(h);
		}
	} catch {
		return null;
	}
	try {
		const dir = paths().DYNAMIC_TRAEFIK_PATH;
		if (existsSync(dir)) {
			for (const f of readdirSync(dir)) {
				if (!/\.(ya?ml|toml)$/.test(f)) continue;
				const text = readFileSync(path.join(dir, f), "utf8");
				for (const h of extractRuleHosts(text)) hosts.add(h);
			}
		}
	} catch {
		return null;
	}
	return hosts;
};

export type PoolCertReport = PoolCert & {
	/** Routed by a live router (null = unknown). */
	inUse: boolean | null;
	/** Safe to prune (superseded, or unrouted with a stuck renewal). */
	stale: boolean;
	/** In use, still on HTTP-01 while DNS-01 is the default, renewal stuck. */
	needsRedeploy: boolean;
};

/** getPoolCertMeta + routing status, for the UI. */
export const getPoolCertReport = async (
	defaultResolver: string,
): Promise<PoolCertReport[]> => {
	const acme = (() => {
		try {
			return readAcmeFile();
		} catch {
			return null;
		}
	})();
	if (!acme) return [];
	const live = await getLiveRouterHosts();
	return analyzeAcme(acme)
		.filter((c) => c.notAfter)
		.map((c) => {
			const daysLeft = daysLeftOf(c);
			const inUse = live
				? [c.domain, ...c.sans].some((h) => hostIsLive(h, live))
				: null;
			return {
				domain: c.domain,
				notAfter: (c.notAfter as Date).toISOString(),
				daysLeft,
				resolver: c.resolver,
				superseded: c.superseded,
				inUse,
				stale: isStaleCert(c, live),
				needsRedeploy:
					!c.superseded &&
					inUse === true &&
					c.resolver === "letsencrypt" &&
					defaultResolver !== "letsencrypt" &&
					daysLeft < RENEWAL_WINDOW_DAYS,
			};
		})
		.sort((a, b) => a.daysLeft - b.daysLeft);
};

const HUB_TRAEFIK_CONTAINER = "nomploy-traefik";

/**
 * Drop stale entries (see isStaleCert) from the hub's acme.json. Traefik keeps
 * its cert store in memory and rewrites acme.json from it, so the hub Traefik is
 * stopped for the edit and started again (a few seconds of hub ingress; the HA
 * pool keeps serving from KV). A timestamped backup of acme.json is kept next to
 * it. Afterwards the KV cert store is re-synced.
 */
export const pruneStaleAcmeCerts = async (): Promise<{
	removed: { domain: string; resolver: string; daysLeft: number }[];
	backup: string | null;
}> => {
	const live = await getLiveRouterHosts();
	const before = readAcmeFile();
	if (!before) return { removed: [], backup: null };
	const stale = analyzeAcme(before).filter((c) => isStaleCert(c, live));
	if (stale.length === 0) return { removed: [], backup: null };

	// Make sure the hub Traefik is a container we can stop/start before touching
	// anything.
	await execAsync(`docker inspect ${HUB_TRAEFIK_CONTAINER} --format '{{.Id}}'`);

	const acmePath = acmeJsonPath();
	const backup = `${acmePath}.bak-${Date.now()}`;
	await execAsync(`docker stop ${HUB_TRAEFIK_CONTAINER}`);
	let removed: { domain: string; resolver: string; daysLeft: number }[] = [];
	try {
		// Re-read after the stop: Traefik may have written renewals meanwhile.
		const current = readAcmeFile() ?? before;
		const drop = analyzeAcme(current).filter((c) => isStaleCert(c, live));
		copyFileSync(acmePath, backup);
		writeFileSync(
			acmePath,
			JSON.stringify(removeAcmeCerts(current, drop), null, "\t"),
			{ mode: 0o600 },
		);
		chmodSync(acmePath, 0o600);
		removed = drop.map((c) => ({
			domain: c.domain,
			resolver: c.resolver,
			daysLeft: daysLeftOf(c),
		}));
	} finally {
		await execAsync(`docker start ${HUB_TRAEFIK_CONTAINER}`);
	}
	await syncTraefikCertsToConsulKV({ force: true }).catch((e) =>
		console.error("traefik-ha: KV re-sync after prune failed:", e),
	);
	return { removed, backup };
};

// Hash of the cert set last written to KV. Lets the frequent auto-resync loop
// (startLoadBalancerCertSyncLoop) skip the delete+re-put when nothing changed, so
// Traefik's consul KV provider doesn't needlessly hot-reload every cycle. The
// manual "Sync certs" button and pool deploy pass force=true to always write.
let lastSyncedCertHash = "";

/**
 * Seed/refresh the LB pool's shared certs into Consul KV as a Traefik dynamic-
 * config subtree (traefik/tls/certificates/<i>/certFile|keyFile, inline PEM).
 * Traefik's `consul` KV provider serves them directly and hot-reloads on change.
 * Idempotent — clears the subtree first so removed certs don't linger.
 *
 * Change-aware: when the cert set is byte-identical to the last successful sync
 * it's a no-op (unless `force`), so the ~10-min auto-resync loop is cheap and
 * doesn't churn KV / trigger Traefik reloads. Returns `changed=false` when it
 * skipped.
 */
export const syncTraefikCertsToConsulKV = async (opts?: {
	force?: boolean;
}): Promise<{ certCount: number; changed: boolean }> => {
	const certs = readAcmeCertificates();
	const hash = createHash("sha256").update(JSON.stringify(certs)).digest("hex");
	if (!opts?.force && hash === lastSyncedCertHash) {
		// The in-memory hash says KV is already in sync — but KV can be wiped
		// out-of-band (a Consul restart in reboot recovery) while this process
		// keeps running, which would otherwise leave the pool certless forever.
		// Verify KV still holds the certs (2 keys each: certFile + keyFile); only
		// skip when it genuinely does, else fall through and re-write them.
		const present = await consulKvKeyCount(KV_CERTS_PREFIX).catch(() => 0);
		if (present >= certs.length * 2) {
			return { certCount: certs.length, changed: false };
		}
	}
	// Drop the stale single-blob key from the earlier design, if present.
	await consulKvDeleteTree("traefik/dynamic-config");
	// Overwrite in place FIRST, then trim leftover indices — never delete the whole
	// tree up front: that left the pool briefly certless on every sync (serving the
	// default cert, and nudging its resolvers to try issuing themselves).
	let i = 0;
	for (const c of certs) {
		await consulKvPut(`${KV_CERTS_PREFIX}/${i}/certFile`, c.cert);
		await consulKvPut(`${KV_CERTS_PREFIX}/${i}/keyFile`, c.key);
		i++;
	}
	for (const idx of await consulKvCertIndices()) {
		if (idx >= certs.length)
			await consulKvDeleteTree(`${KV_CERTS_PREFIX}/${idx}/`);
	}
	lastSyncedCertHash = hash;
	return { certCount: certs.length, changed: true };
};

/**
 * Deploy (or update) the HA Traefik system job on the control plane. Seeds the
 * shared certs into Consul KV first, then writes the HCL and `nomad job run`s it.
 * Runs on nodes tagged nomploy_lb=true; a no-op on a cluster with no such nodes.
 */
export const deployTraefikHaSystemJob = async (): Promise<{
	certCount: number;
}> => {
	const { certCount } = await syncTraefikCertsToConsulKV({ force: true });
	// Structured OTLP access logs when observability + LB logs are enabled. Strip
	// the URL scheme (Traefik gRPC endpoint is host:port) and derive TLS from it.
	const otel = getOtelConfig();
	const ep = (otel.otlpEndpoint ?? "").trim();
	const lbLogs =
		otel.enabled && otel.shipLoadBalancerLogs && ep
			? {
					endpoint: ep.replace(/^https?:\/\//i, ""),
					headers: otel.otlpHeaders ?? {},
					insecure: !/^https:\/\//i.test(ep),
				}
			: undefined;
	const hcl = generateTraefikHaJob({
		consulToken: consulToken(),
		email: resolveAcmeEmail(),
		lbLogs,
		crowdsec: getCrowdsecBouncer() ?? undefined,
	});
	const encoded = encodeBase64(hcl);
	const jobFilePath = `/etc/nomploy/jobs/${JOB_NAME}.nomad.hcl`;
	const command = `
set -e
mkdir -p /etc/nomploy/jobs
echo "${encoded}" | base64 -d > "${jobFilePath}"
if ! nomad job run "${jobFilePath}" 2>&1; then
	echo "Error: Traefik HA job deployment failed"
	exit 1
fi
echo "Traefik HA system job deployed"
`;
	await execAsync(command);
	return { certCount };
};

/** Stop + purge the HA Traefik system job (removes it from every LB node). */
export const stopTraefikHaSystemJob = async (): Promise<void> => {
	await execAsync(`nomad job stop -purge ${JOB_NAME} 2>&1 || true`);
};

export const TRAEFIK_HA_JOB_NAME = JOB_NAME;
