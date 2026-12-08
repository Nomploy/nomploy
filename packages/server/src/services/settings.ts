import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	execAsync,
	execAsyncRemote,
} from "@nomploy/server/utils/process/execAsync";
import { and, eq } from "drizzle-orm";
import { parse, stringify } from "yaml";
import { paths } from "../constants";

import { db } from "../db";
import { compose, dnsProvider } from "../db/schema";
import {
	initializeStandaloneTraefik,
	type TraefikOptions,
} from "../setup/traefik-setup";
import {
	collectPanelEnv,
	getPanelNomadDeployCommand,
	PANEL_JOB_NAME,
	resolvePanelImage,
} from "../utils/builders/nomad-panel";
export interface IUpdateData {
	latestVersion: string | null;
	updateAvailable: boolean;
}

export const DEFAULT_UPDATE_DATA: IUpdateData = {
	latestVersion: null,
	updateAvailable: false,
};

/** Returns current Nomploy docker image tag or `latest` by default. */
export const getNomployImageTag = () => {
	return process.env.RELEASE_TAG || "latest";
};

/**
 * Parse an image reference into registry / repository / tag.
 * "ghcr.io/nomploy/nomploy:latest" -> { registry, repository: "nomploy/nomploy",
 * tag: "latest" }. A ":" before the first "/" is a registry port, not a tag.
 */
const parseImageRef = (ref: string) => {
	let rest = ref;
	let tag = "latest";
	const lastColon = rest.lastIndexOf(":");
	const lastSlash = rest.lastIndexOf("/");
	if (lastColon > lastSlash) {
		tag = rest.slice(lastColon + 1);
		rest = rest.slice(0, lastColon);
	}
	const firstSlash = rest.indexOf("/");
	const maybeRegistry = firstSlash === -1 ? "" : rest.slice(0, firstSlash);
	const hasRegistry =
		maybeRegistry.includes(".") || maybeRegistry.includes(":");
	const registry = hasRegistry ? maybeRegistry : "registry-1.docker.io";
	const repository = hasRegistry ? rest.slice(firstSlash + 1) : rest;
	return { registry, repository, tag };
};

/**
 * The manifest digest the **running** panel container is actually on — not the
 * digest of whatever `:latest` happens to be pulled on the host. Those diverge
 * whenever `:latest` was force-pulled without the container restarting (e.g. a
 * canary that was auto-reverted), which made the old check report "no update"
 * while the running panel was in fact behind. We resolve the digest from the
 * live container's image, so it reflects what is served right now.
 *
 * Falls back to inspecting `ref` directly if the container can't be located
 * (e.g. running outside Nomad).
 */
const getRunningImageDigest = async (ref: string): Promise<string | null> => {
	const digestOf = async (image: string): Promise<string | null> => {
		try {
			const { stdout } = await execAsync(
				`docker image inspect ${image} --format '{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}'`,
			);
			const digest = stdout.trim().split("@")[1];
			return digest || null;
		} catch {
			return null;
		}
	};
	try {
		// The panel runs as the Nomad task "nomploy"; find its live container's
		// image, then read that image's RepoDigest (its manifest digest).
		const { stdout } = await execAsync(
			`docker ps --filter "label=com.hashicorp.nomad.task_name=nomploy" --format '{{.Image}}' | head -1`,
		);
		const runningImage = stdout.trim();
		if (runningImage) {
			const digest = await digestOf(runningImage);
			if (digest) return digest;
		}
	} catch {
		// fall through to inspecting the ref
	}
	return digestOf(ref);
};

/** Split a version/tag into numeric parts: "v0.30.2" -> [0, 30, 2]. */
const semverParts = (v: string): number[] =>
	v
		.replace(/^v/, "")
		.split(/[.-]/)
		.map((n) => Number.parseInt(n, 10) || 0);

/** >0 if a is newer than b, <0 if older, 0 if equal (numeric semver compare). */
const compareSemver = (a: string, b: string): number => {
	const [pa, pb] = [semverParts(a), semverParts(b)];
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
	}
	return 0;
};

/**
 * The current manifest digest of `registry/repository:tag` from the registry v2
 * API, following the standard WWW-Authenticate bearer-token challenge (works for
 * GHCR's anonymous pull token on a public package, and Docker Hub, etc.).
 */
const getRemoteManifestDigest = async (
	registry: string,
	repository: string,
	tag: string,
): Promise<string | null> => {
	const url = `https://${registry}/v2/${repository}/manifests/${tag}`;
	const accept = [
		"application/vnd.oci.image.index.v1+json",
		"application/vnd.docker.distribution.manifest.list.v2+json",
		"application/vnd.oci.image.manifest.v1+json",
		"application/vnd.docker.distribution.manifest.v2+json",
	].join(", ");
	const fetchManifest = (token?: string) =>
		fetch(url, {
			method: "GET",
			headers: {
				Accept: accept,
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
		});

	let res = await fetchManifest();
	if (res.status === 401) {
		const challenge = res.headers.get("www-authenticate") || "";
		const realm = /realm="([^"]+)"/.exec(challenge)?.[1];
		const service = /service="([^"]+)"/.exec(challenge)?.[1];
		const scope =
			/scope="([^"]+)"/.exec(challenge)?.[1] || `repository:${repository}:pull`;
		if (realm) {
			const tokenUrl = new URL(realm);
			if (service) tokenUrl.searchParams.set("service", service);
			tokenUrl.searchParams.set("scope", scope);
			const tokenRes = await fetch(tokenUrl.toString());
			const { token } = (await tokenRes.json()) as { token?: string };
			if (token) res = await fetchManifest(token);
		}
	}
	if (!res.ok) return null;
	return res.headers.get("docker-content-digest");
};

/**
 * Is a newer panel image available? Compares the digest the panel image
 * (NOMPLOY_IMAGE, e.g. ghcr.io/nomploy/nomploy:latest) was last pulled at
 * against that tag's current registry digest. A moving tag (:latest/:canary)
 * that advanced upstream reports an update; a pinned :sha-* never does.
 *
 * Replaces the old Docker Hub + `docker service inspect` (Swarm) check, neither
 * of which applies to the GHCR + Nomad deployment. The digest comparison is the
 * same signal the reload path acts on: force_pull fetches exactly this digest.
 */
/**
 * The newest published release tag (e.g. "v0.30.1"), from the GitHub tags API,
 * so the Update panel shows the real version rather than "latest (<digest>)".
 * Picks the highest semver v-tag (GitHub's tag order isn't guaranteed). Null on
 * any failure — callers fall back to the digest label.
 */
const getReleaseTagsDesc = async (repository: string): Promise<string[]> => {
	try {
		const res = await fetch(
			`https://api.github.com/repos/${repository}/tags?per_page=30`,
			{
				headers: {
					"User-Agent": "nomploy",
					Accept: "application/vnd.github+json",
				},
			},
		);
		if (!res.ok) return [];
		const tags = (await res.json()) as { name: string }[];
		return tags
			.map((t) => t.name)
			.filter((n) => /^v?\d+\.\d+\.\d+/.test(n))
			.sort(compareSemver)
			.reverse();
	} catch {
		return [];
	}
};

/**
 * Is a newer panel available for the current channel?
 *
 * On the RELEASE channel (`:latest`) the honest signal is the **running**
 * version vs the newest published release tag — a plain semver comparison. This
 * is immune to the host having `:latest` pulled to a newer digest without the
 * container being restarted (the reverted-canary case that made the old
 * digest-only check report "no update" while the panel was really behind).
 * `currentVersion` is the running `packageInfo.version` (e.g. "v0.30.0"), passed
 * in by the router since it lives in the app package.
 *
 * On moving/pinned tags (`:edge`, `:sha-*`) version tags aren't meaningful, so
 * we fall back to comparing the running container's manifest digest against the
 * tag's current registry digest. The release path also falls back to this if the
 * GitHub tags API is unreachable.
 */
export const getUpdateData = async (
	currentVersion?: string,
): Promise<IUpdateData> => {
	try {
		const imageRef =
			process.env.NOMPLOY_IMAGE || "ghcr.io/nomploy/nomploy:latest";
		const { registry, repository, tag } = parseImageRef(imageRef);

		// Release channel: compare running version against published release tags.
		if (tag === "latest" && currentVersion) {
			const tags = await getReleaseTagsDesc(repository);
			if (tags.length > 0) {
				// Only tags newer than what's running, highest first.
				const newer = tags.filter((t) => compareSemver(t, currentVersion) > 0);
				// release.sh pushes the git tag FIRST (it triggers the build), so the
				// newest tag can exist ~10 min before CI publishes its image. Report the
				// highest newer tag whose image is actually pullable — so a pending or
				// failed top build doesn't mask older, already-published updates.
				for (const t of newer) {
					const published = await getRemoteManifestDigest(
						registry,
						repository,
						t,
					);
					if (published) {
						return { updateAvailable: true, latestVersion: t };
					}
				}
				// Either up to date, or newer tags exist but none is published yet.
				return { updateAvailable: false, latestVersion: null };
			}
			// GitHub unreachable — fall through to the digest comparison below.
		}

		const [localDigest, remoteDigest] = await Promise.all([
			getRunningImageDigest(imageRef),
			getRemoteManifestDigest(registry, repository, tag),
		]);
		if (!remoteDigest || !localDigest) return DEFAULT_UPDATE_DATA;
		const updateAvailable = localDigest !== remoteDigest;
		if (!updateAvailable) return { updateAvailable, latestVersion: null };
		// Show the real release version when we can resolve it; else the digest.
		const releaseTag = (await getReleaseTagsDesc(repository))[0] ?? null;
		return {
			updateAvailable,
			latestVersion:
				releaseTag ??
				`${tag} (${remoteDigest.replace("sha256:", "").slice(0, 12)})`,
		};
	} catch (error) {
		console.error("Error fetching update data:", error);
		return DEFAULT_UPDATE_DATA;
	}
};

interface TreeDataItem {
	id: string;
	name: string;
	type: "file" | "directory";
	children?: TreeDataItem[];
}

export const readDirectory = async (
	dirPath: string,
	serverId?: string,
): Promise<TreeDataItem[]> => {
	if (serverId) {
		const { stdout } = await execAsyncRemote(
			serverId,
			`
process_items() {
    local parent_dir="$1"
    local __resultvar=$2

    local items_json=""
    local first=true
    for item in "$parent_dir"/*; do
        [ -e "$item" ] || continue
        process_item "$item" item_json
        if [ "$first" = true ]; then
            first=false
            items_json="$item_json"
        else
            items_json="$items_json,$item_json"
        fi
    done

    eval $__resultvar="'[$items_json]'"
}

process_item() {
    local item_path="$1"
    local __resultvar=$2

    local item_name=$(basename "$item_path")
    local escaped_name=$(echo "$item_name" | sed 's/"/\\"/g')
    local escaped_path=$(echo "$item_path" | sed 's/"/\\"/g')

    if [ -d "$item_path" ]; then
        # Is directory
        process_items "$item_path" children_json
        local json='{"id":"'"$escaped_path"'","name":"'"$escaped_name"'","type":"directory","children":'"$children_json"'}'
    else
        # Is file
        local json='{"id":"'"$escaped_path"'","name":"'"$escaped_name"'","type":"file"}'
    fi

    eval $__resultvar="'$json'"
}

root_dir=${dirPath}

process_items "$root_dir" json_output

echo "$json_output"
			`,
		);
		const result = JSON.parse(stdout);
		return result;
	}

	const stack = [dirPath];
	const result: TreeDataItem[] = [];
	const parentMap: Record<string, TreeDataItem[]> = {};

	while (stack.length > 0) {
		const currentPath = stack.pop();
		if (!currentPath) continue;

		const items = readdirSync(currentPath, { withFileTypes: true });
		const currentDirectoryResult: TreeDataItem[] = [];

		for (const item of items) {
			const fullPath = join(currentPath, item.name);
			if (item.isDirectory()) {
				stack.push(fullPath);
				const directoryItem: TreeDataItem = {
					id: fullPath,
					name: item.name,
					type: "directory",
					children: [],
				};
				currentDirectoryResult.push(directoryItem);
				parentMap[fullPath] = directoryItem.children as TreeDataItem[];
			} else {
				const fileItem: TreeDataItem = {
					id: fullPath,
					name: item.name,
					type: "file",
				};
				currentDirectoryResult.push(fileItem);
			}
		}

		if (parentMap[currentPath]) {
			parentMap[currentPath].push(...currentDirectoryResult);
		} else {
			result.push(...currentDirectoryResult);
		}
	}
	return result;
};

// Control-plane resources (nomploy-redis, nomploy-traefik, …) run as standalone
// docker containers on Nomad; the Swarm "service" case is gone (the panel itself
// is a Nomad job, handled separately in reloadDockerResource).
export const getDockerResourceType = async (
	resourceName: string,
	serverId?: string,
): Promise<"standalone" | "unknown"> => {
	try {
		const command = `docker inspect "${resourceName}" >/dev/null 2>&1 && echo "standalone" || echo "unknown"`;
		const { stdout } = serverId
			? await execAsyncRemote(serverId, command)
			: await execAsync(command);
		return stdout.trim() === "standalone" ? "standalone" : "unknown";
	} catch (error) {
		console.error(error);
		return "unknown";
	}
};

export const reloadDockerResource = async (
	resourceName: string,
	serverId?: string,
) => {
	// The panel runs as a Nomad job named "nomploy" (its container is
	// nomploy-<allocId>, so it isn't a plain service/standalone). Self-update the
	// Dokploy way: re-submit the job with the resolved image. `nomad job run`
	// pulls it and rolling-restarts the allocation in place — the Nomad
	// equivalent of Swarm's `docker service update --image`.
	if (resourceName === PANEL_JOB_NAME) {
		// Reload the panel on its CURRENT image (NOMPLOY_IMAGE); force_pull in the
		// job re-pulls a moving tag (:latest/:canary) to its newest digest. We
		// deliberately don't map `version` (packageInfo.version, e.g. v0.29.7) to a
		// tag — those release tags aren't published to the registry (only :latest
		// and :sha-*), so doing so fails the image pull.
		const image = resolvePanelImage();
		const command = await getPanelNomadDeployCommand(image, collectPanelEnv());
		if (serverId) {
			await execAsyncRemote(serverId, command);
		} else {
			await execAsync(command);
		}
		return;
	}

	const resourceType = await getDockerResourceType(resourceName, serverId);
	if (resourceType !== "standalone") {
		throw new Error("Resource type not found");
	}
	const command = `docker restart ${resourceName}`;
	if (serverId) {
		await execAsyncRemote(serverId, command);
	} else {
		await execAsync(command);
	}
};

export const readEnvironmentVariables = async (
	resourceName: string,
	serverId?: string,
) => {
	const resourceType = await getDockerResourceType(resourceName, serverId);
	if (resourceType !== "standalone") {
		return "";
	}
	const command = `docker container inspect ${resourceName} --format '{{json .Config.Env}}'`;
	let result = "";
	if (serverId) {
		const { stdout } = await execAsyncRemote(serverId, command);
		result = stdout.trim();
	} else {
		const { stdout } = await execAsync(command);
		result = stdout.trim();
	}
	if (result === "null") {
		return "";
	}
	return JSON.parse(result)?.join("\n");
};

export const readPorts = async (
	resourceName: string,
	serverId?: string,
): Promise<
	{ targetPort: number; publishedPort: number; protocol?: string }[]
> => {
	const resourceType = await getDockerResourceType(resourceName, serverId);
	if (resourceType !== "standalone") {
		throw new Error("Resource type not found");
	}
	const command = `docker container inspect ${resourceName} --format '{{json .NetworkSettings.Ports}}'`;
	let result = "";
	if (serverId) {
		const { stdout } = await execAsyncRemote(serverId, command);
		result = stdout.trim();
	} else {
		const { stdout } = await execAsync(command);
		result = stdout.trim();
	}

	if (result === "null") {
		return [];
	}

	const parsedResult = JSON.parse(result);

	const ports: {
		targetPort: number;
		publishedPort: number;
		protocol?: string;
	}[] = [];
	const seenPorts = new Set<string>();
	for (const key in parsedResult) {
		if (Object.hasOwn(parsedResult, key)) {
			const containerPortMappings = parsedResult[key];
			const protocol = key.split("/")[1];
			const targetPort = Number.parseInt(key.split("/")[0] ?? "0", 10);

			// Take only the first mapping to avoid duplicates (IPv4 and IPv6)
			const firstMapping = containerPortMappings[0];
			if (firstMapping) {
				const publishedPort = Number.parseInt(firstMapping.HostPort, 10);
				const portKey = `${targetPort}-${publishedPort}-${protocol}`;
				if (!seenPorts.has(portKey)) {
					seenPorts.add(portKey);
					ports.push({
						targetPort: targetPort,
						publishedPort: publishedPort,
						protocol: protocol,
					});
				}
			}
		}
	}
	return ports.filter(
		(port: any) => port.targetPort !== 80 && port.targetPort !== 443,
	);
};

export const checkPortInUse = async (
	port: number,
	serverId?: string,
): Promise<{ isInUse: boolean; conflictingContainer?: string }> => {
	try {
		// Check if port is in use by a Docker container
		const dockerCommand = `docker ps -a --format '{{.Names}}' | grep -v '^nomploy-traefik$' | while read name; do docker port "$name" 2>/dev/null | grep -q ':${port}' && echo "$name" && break; done || true`;
		const { stdout: dockerOut } = serverId
			? await execAsyncRemote(serverId, dockerCommand)
			: await execAsync(dockerCommand);

		const container = dockerOut.trim();

		if (container) {
			return {
				isInUse: true,
				conflictingContainer: `container "${container}"`,
			};
		}

		// Check if port is in use by a host-level service (non-Docker)
		// Nomploy runs inside a container, so we spawn an ephemeral container
		// with --net=host to share the host's network stack and use nc -z to
		// check if something is listening on the port
		const hostCommand = `docker run --rm --net=host busybox sh -c 'nc -z 0.0.0.0 ${port} 2>/dev/null && echo in_use || echo free'`;
		const { stdout: hostOut } = serverId
			? await execAsyncRemote(serverId, hostCommand)
			: await execAsync(hostCommand);

		if (hostOut.includes("in_use")) {
			return {
				isInUse: true,
				conflictingContainer: "a host-level service",
			};
		}

		return { isInUse: false };
	} catch (error) {
		console.error("Error checking port availability:", error);
		return { isInUse: false };
	}
};

/**
 * Single-token ACME DNS-01 providers supported for the "letsencrypt-dns" resolver.
 * `lego` is Traefik/lego's provider id (may differ from ours, e.g. gandiv5); `env`
 * are the env vars lego reads — the one stored token fills them all. Multi-secret
 * providers (e.g. route53) would need a credentials map + are intentionally omitted
 * for now. Keep in sync with the UI list in show-dns-providers.tsx.
 */
export const DNS01_PROVIDERS: Record<string, { lego: string; env: string[] }> =
	{
		cloudflare: {
			lego: "cloudflare",
			env: ["CF_DNS_API_TOKEN", "CLOUDFLARE_DNS_API_TOKEN"],
		},
		digitalocean: { lego: "digitalocean", env: ["DO_AUTH_TOKEN"] },
		linode: { lego: "linode", env: ["LINODE_TOKEN"] },
		vultr: { lego: "vultr", env: ["VULTR_API_KEY"] },
		hetzner: { lego: "hetzner", env: ["HETZNER_API_KEY"] },
		gandi: { lego: "gandiv5", env: ["GANDIV5_PERSONAL_ACCESS_TOKEN"] },
		// AWS Route 53. Creds are stored in the single `token` field as
		// `accessKeyId:secretAccessKey[:region]` (region optional — Route 53 is global,
		// defaults to us-east-1). lego's route53 provider reads them from AWS_* env.
		route53: {
			lego: "route53",
			env: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"],
		},
	};

/**
 * The `KEY=VALUE` env entries to inject into Traefik for a DNS-01 provider's creds.
 * Most providers use one token for every env key; Route 53 packs
 * `accessKeyId:secretAccessKey[:region]` into `token` and maps the parts to the
 * AWS_* vars positionally (region defaults to us-east-1).
 */
export const dnsProviderEnvEntries = (
	provider: string,
	token: string,
): string[] => {
	const spec = DNS01_PROVIDERS[provider];
	if (!spec || !token) return [];
	if (provider === "route53") {
		const [accessKeyId, secretAccessKey, region] = token.split(":");
		if (!accessKeyId || !secretAccessKey) return [];
		return [
			`AWS_ACCESS_KEY_ID=${accessKeyId}`,
			`AWS_SECRET_ACCESS_KEY=${secretAccessKey}`,
			`AWS_REGION=${region || "us-east-1"}`,
		];
	}
	return spec.env.map((key) => `${key}=${token}`);
};

/**
 * Env entries carrying the creds of EVERY enabled DNS provider — Traefik holds a
 * separate `letsencrypt-<provider>` resolver per provider, so e.g. Cloudflare +
 * Route 53 certs can be issued side by side (each needs its own env:
 * CF_DNS_API_TOKEN vs AWS_*). Different providers use different env keys.
 */
export const getDnsProviderTraefikEnv = async (): Promise<string[]> => {
	const activeDnsProviders = await db.query.dnsProvider.findMany({
		where: eq(dnsProvider.enabled, true),
		columns: { provider: true, token: true },
	});
	const env: string[] = [];
	for (const p of activeDnsProviders) {
		if (!p.token) continue;
		env.push(...dnsProviderEnvEntries(p.provider, p.token));
	}
	return env;
};

/**
 * Self-heal: if the hub Traefik container is missing any enabled DNS provider's
 * env key (e.g. it was recreated by an older code path that dropped env), recreate
 * it via writeTraefikSetup so DNS-01 issuance/renewal works again. Returns the
 * missing keys (empty = healthy / nothing to do).
 */
export const ensureTraefikDnsEnv = async (): Promise<string[]> => {
	const wanted = (await getDnsProviderTraefikEnv()).map(
		(e) => e.split("=")[0] ?? "",
	);
	if (wanted.length === 0) return [];
	const { getRemoteDocker } = await import("../utils/servers/remote-docker");
	const docker = await getRemoteDocker();
	let have: string[] = [];
	try {
		const info = await docker.getContainer("nomploy-traefik").inspect();
		have = (info.Config?.Env ?? []).map((e) => e.split("=")[0] ?? "");
	} catch {
		return []; // no standalone hub Traefik here
	}
	const missing = wanted.filter((k) => k && !have.includes(k));
	if (missing.length === 0) return [];
	console.warn(
		`traefik: hub container missing DNS provider env (${missing.join(", ")}) — recreating`,
	);
	await writeTraefikSetup({ skipPull: true });
	return missing;
};

export const writeTraefikSetup = async (input: TraefikOptions) => {
	const resourceType = await getDockerResourceType(
		"nomploy-traefik",
		input.serverId,
	);

	// Traefik runs as a standalone container (install.sh); the Swarm service
	// variant is gone.
	if (resourceType !== "standalone") {
		throw new Error("Traefik resource type not found");
	}
	// Keep the DNS-01 provider token in Traefik's env on EVERY recreate. This
	// wrapper is the single recreate path (writeTraefikEnv, updateTraefikPorts and
	// the DNS reconfigure all go through it), so a later env/port change never drops
	// DNS-01. The token never appears in traefik.yml.
	// (initializeStandaloneTraefik merges the DNS provider creds itself — see
	// getDnsProviderTraefikEnv — so every recreate path keeps DNS-01 working.)
	// `env` undefined → initializeStandaloneTraefik keeps the current container's.
	await initializeStandaloneTraefik({
		env: input.env,
		additionalPorts: input.additionalPorts,
		serverId: input.serverId,
		skipPull: input.skipPull,
	});
	await reconnectServicesToTraefik(input.serverId);
};

/**
 * Make ACME DNS-01 available as an ADDITIONAL cert resolver ("letsencrypt-dns")
 * without touching the default "letsencrypt" (HTTP-01) resolver — so existing
 * domains keep issuing via HTTP-01 (which works for ANY domain pointing at the
 * server), and DNS-01 is used only by domains that opt into it (wildcards, or the
 * future HA "LoadBalancer" where the HTTP-01 challenge can't reliably reach the
 * issuing instance). DNS-01 only works for zones in the provider's account, so
 * making it the global default would break domains hosted elsewhere.
 *
 * Edits traefik.yml SURGICALLY (only certificatesResolvers) so custom
 * entrypoints/ports/consul-token/accessLog/email stay intact, and shares the
 * existing acme.json storage (Traefik keys certs per resolver). Then recreates
 * Traefik (writeTraefikSetup injects the provider token env). Hub only for now.
 */
export const reconfigureTraefikForDns = async (serverId?: string) => {
	const { MAIN_TRAEFIK_PATH } = paths(!!serverId);
	const ymlPath = join(MAIN_TRAEFIK_PATH, "traefik.yml");
	// ALL enabled providers (multiple can be active — one resolver per provider).
	const enabledProviders = await db.query.dnsProvider.findMany({
		where: eq(dnsProvider.enabled, true),
		columns: { provider: true },
	});
	if (existsSync(ymlPath)) {
		// biome-ignore lint/suspicious/noExplicitAny: traefik.yml is free-form YAML
		const cfg = (parse(readFileSync(ymlPath, "utf8")) ?? {}) as any;
		cfg.certificatesResolvers = cfg.certificatesResolvers ?? {};
		// NOTE: never modify the default "letsencrypt" (HTTP-01) resolver here.
		const email =
			cfg.certificatesResolvers.letsencrypt?.acme?.email ?? "office@localhost";
		const mkResolver = (lego: string) => ({
			acme: {
				email,
				// Same store as HTTP-01; Traefik keys certs per resolver name.
				storage: "/etc/traefik/acme.json",
				dnsChallenge: {
					provider: lego,
					resolvers: ["1.1.1.1:53", "8.8.8.8:53"],
				},
			},
		});
		// Drop any stale per-provider resolvers we previously wrote; rebuild from the
		// current enabled set. (Leaves non-"letsencrypt-*" resolvers untouched.)
		for (const name of Object.keys(cfg.certificatesResolvers)) {
			if (name.startsWith("letsencrypt-"))
				delete cfg.certificatesResolvers[name];
		}
		// A `letsencrypt-<provider>` resolver per enabled provider; each domain is
		// stamped with the one whose zone owns it (services/cert-resolver.ts).
		const specs = enabledProviders
			.map((p) => ({ provider: p.provider, spec: DNS01_PROVIDERS[p.provider] }))
			.filter((x) => x.spec);
		for (const { provider, spec } of specs) {
			if (spec)
				cfg.certificatesResolvers[`letsencrypt-${provider}`] = mkResolver(
					spec.lego,
				);
		}
		// Back-compat alias used as the default/fallback (panel + already-stamped
		// domains reference `letsencrypt-dns`): prefer Cloudflare if enabled, else the
		// first enabled provider. Removed entirely when nothing is enabled.
		const fallback = specs.find((x) => x.provider === "cloudflare") ?? specs[0];
		if (fallback?.spec) {
			cfg.certificatesResolvers["letsencrypt-dns"] = mkResolver(
				fallback.spec.lego,
			);
		}
		writeFileSync(ymlPath, stringify(cfg));
	}
	// Recreate Traefik in the BACKGROUND with a fast (no-pull) recreate. The panel
	// is served THROUGH Traefik, so awaiting a full recreate here would drop the
	// panel connection mid-request (looks like a crash). Firing it off lets the
	// caller's response return over the still-up Traefik; then Traefik blips for a
	// few seconds and the browser reconnects.
	void writeTraefikSetup({ serverId, skipPull: true }).catch((err) =>
		console.error("reconfigureTraefikForDns recreate:", err),
	);
};

export const reconnectServicesToTraefik = async (serverId?: string) => {
	const composeResult = await db.query.compose.findMany({
		where: and(
			...(serverId ? [eq(compose.serverId, serverId)] : []),
			eq(compose.isolatedDeployment, true),
		),
	});

	if (!composeResult) {
		return;
	}
	let commands = "";

	for (const compose of composeResult) {
		commands += `docker network connect ${compose.appName} $(docker ps --filter "name=nomploy-traefik" -q) >/dev/null 2>&1\n`;
	}

	if (serverId) {
		await execAsyncRemote(serverId, commands);
	} else {
		await execAsync(commands);
	}
};
