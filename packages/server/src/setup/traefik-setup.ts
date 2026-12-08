import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import type { ContainerCreateOptions } from "dockerode";
import { stringify } from "yaml";
import { paths } from "../constants";
import { getRemoteDocker } from "../utils/servers/remote-docker";
import type { FileConfig } from "../utils/traefik/file-types";
import type { MainTraefikConfig } from "../utils/traefik/types";

export const TRAEFIK_SSL_PORT =
	Number.parseInt(process.env.TRAEFIK_SSL_PORT!, 10) || 443;
export const TRAEFIK_PORT =
	Number.parseInt(process.env.TRAEFIK_PORT!, 10) || 80;
export const TRAEFIK_HTTP3_PORT =
	Number.parseInt(process.env.TRAEFIK_HTTP3_PORT!, 10) || 443;
export const TRAEFIK_VERSION = process.env.TRAEFIK_VERSION || "3.6.7";

// A semver like "3.6.7" — the only shape we accept for a Traefik image tag.
const TRAEFIK_VERSION_RE = /^\d+\.\d+\.\d+$/;

// The stored version lives next to the main Traefik config so a recreate always
// picks it up. Falls back to the env/default when the file is missing/invalid.
const traefikVersionFile = (serverId?: string): string => {
	const { MAIN_TRAEFIK_PATH } = paths(!!serverId);
	return path.join(MAIN_TRAEFIK_PATH, "traefik-version");
};

/**
 * Resolve the Traefik version to run. Reads the stored `traefik-version` file
 * (set via the panel's upgrade action); falls back to `process.env.TRAEFIK_VERSION`
 * or the pinned default when the file is missing or malformed.
 */
export const getTraefikVersion = (serverId?: string): string => {
	try {
		const stored = readFileSync(traefikVersionFile(serverId), "utf8").trim();
		if (TRAEFIK_VERSION_RE.test(stored)) {
			return stored;
		}
	} catch {
		// fall through to the env/default
	}
	return TRAEFIK_VERSION;
};

/**
 * Persist the Traefik version to run. Validates the semver shape (throws on bad
 * input) and writes it to the `traefik-version` file so subsequent recreates and
 * HA-pool deploys use it.
 */
export const setTraefikVersion = (version: string, serverId?: string): void => {
	const trimmed = version.trim();
	if (!TRAEFIK_VERSION_RE.test(trimmed)) {
		throw new Error(`Invalid Traefik version: ${version}`);
	}
	const { MAIN_TRAEFIK_PATH } = paths(!!serverId);
	mkdirSync(MAIN_TRAEFIK_PATH, { recursive: true });
	writeFileSync(
		path.join(MAIN_TRAEFIK_PATH, "traefik-version"),
		trimmed,
		"utf8",
	);
};

export interface TraefikOptions {
	env?: string[];
	serverId?: string;
	additionalPorts?: {
		targetPort: number;
		publishedPort: number;
		protocol?: string;
	}[];
	// Skip the image pull on recreate — the image is already present, so a config/
	// env change (e.g. DNS-01 toggle) recreates fast instead of a ~20-30s pull that
	// takes the whole ingress (incl. the panel) down for the duration.
	skipPull?: boolean;
}

// Image-provided env that must not be pinned from an old container (a newer
// image may change it).
const IMAGE_ENV_KEYS = new Set(["PATH"]);

/**
 * The env for a (re)created hub Traefik. Callers that don't pass `env` (CrowdSec
 * toggles, access-log enable, Traefik upgrade) used to recreate the container
 * with NO env, silently dropping the DNS-01 provider creds — every DNS-01
 * renewal then failed until something re-ran writeTraefikSetup. Now:
 *  - no `env` given → keep the current container's env (minus image defaults);
 *  - on the hub, always merge the enabled DNS providers' creds (keys already
 *    present win).
 */
const resolveTraefikEnv = async (
	docker: Awaited<ReturnType<typeof getRemoteDocker>>,
	containerName: string,
	env: string[] | undefined,
	serverId?: string,
): Promise<string[]> => {
	let base = env;
	if (!base) {
		try {
			const info = await docker.getContainer(containerName).inspect();
			base = (info.Config?.Env ?? []).filter(
				(e) => !IMAGE_ENV_KEYS.has(e.split("=")[0] ?? ""),
			);
		} catch {
			base = [];
		}
	}
	const out = [...base];
	if (!serverId) {
		try {
			const { getDnsProviderTraefikEnv } = await import("../services/settings");
			for (const entry of await getDnsProviderTraefikEnv()) {
				const key = entry.split("=")[0];
				if (!out.some((e) => e.startsWith(`${key}=`))) out.push(entry);
			}
		} catch (e) {
			console.error("traefik: couldn't load DNS provider env:", e);
		}
	}
	return out;
};

export const initializeStandaloneTraefik = async ({
	env,
	serverId,
	skipPull,
}: TraefikOptions = {}) => {
	const { MAIN_TRAEFIK_PATH, DYNAMIC_TRAEFIK_PATH } = paths(!!serverId);
	const imageName = `traefik:v${getTraefikVersion(serverId)}`;
	const containerName = "nomploy-traefik";

	// Host networking (matching install.sh): Traefik binds 80/443/8080 (via its
	// entrypoints + api.insecure) directly on the host, so no docker port
	// bindings or overlay network are needed — the removed Swarm `nomploy-network`
	// overlay is gone. `additionalPorts` no longer maps to docker port bindings on
	// host networking (custom ports need a Traefik entrypoint instead).
	// ExtraHosts keeps the panel's own domain route (http://nomploy:3000)
	// resolvable, exactly as install.sh does with --add-host.
	const docker = await getRemoteDocker(serverId);
	const finalEnv = await resolveTraefikEnv(
		docker,
		containerName,
		env,
		serverId,
	);

	const settings: ContainerCreateOptions = {
		name: containerName,
		Image: imageName,
		HostConfig: {
			NetworkMode: "host",
			ExtraHosts: ["nomploy:127.0.0.1"],
			RestartPolicy: {
				Name: "always",
			},
			Binds: [
				`${MAIN_TRAEFIK_PATH}/traefik.yml:/etc/traefik/traefik.yml`,
				// Let's Encrypt cert store — must match certificatesResolvers.storage
				// in traefik.yml (/etc/traefik/acme.json, as install.sh writes it), or
				// a recreate loses the existing certs and re-issues.
				`${MAIN_TRAEFIK_PATH}/acme.json:/etc/traefik/acme.json`,
				`${DYNAMIC_TRAEFIK_PATH}:/etc/nomploy/traefik/dynamic`,
				"/var/run/docker.sock:/var/run/docker.sock",
			],
		},
		Env: finalEnv,
	};

	if (!skipPull) {
		try {
			await docker.pull(imageName);
			await new Promise((resolve) => setTimeout(resolve, 3000));
			console.log("Traefik Image Pulled ✅");
		} catch (error) {
			console.log("Traefik Image Not Found: Pulling ", error);
		}
	}
	try {
		const container = docker.getContainer(containerName);
		await container.remove({ force: true });
		await new Promise((resolve) => setTimeout(resolve, 5000));
	} catch {}

	try {
		await docker.createContainer(settings);
		const newContainer = docker.getContainer(containerName);
		await newContainer.start();
		console.log("Traefik Started ✅");
	} catch (error) {
		console.log("Traefik Not Found: Starting ", error);
	}
};

export const createDefaultServerTraefikConfig = () => {
	const { DYNAMIC_TRAEFIK_PATH } = paths();
	const configFilePath = path.join(DYNAMIC_TRAEFIK_PATH, "nomploy.yml");

	if (existsSync(configFilePath)) {
		console.log("Default traefik config already exists");
		return;
	}

	const appName = "nomploy";
	const serviceURLDefault = `http://${appName}:${process.env.PORT || 3000}`;
	const config: FileConfig = {
		http: {
			routers: {
				[`${appName}-router-app`]: {
					rule: `Host(\`${appName}.docker.localhost\`) && PathPrefix(\`/\`)`,
					service: `${appName}-service-app`,
					entryPoints: ["web"],
				},
			},
			services: {
				[`${appName}-service-app`]: {
					loadBalancer: {
						servers: [{ url: serviceURLDefault }],
						passHostHeader: true,
					},
				},
			},
		},
	};

	const yamlStr = stringify(config);
	mkdirSync(DYNAMIC_TRAEFIK_PATH, { recursive: true });
	writeFileSync(
		path.join(DYNAMIC_TRAEFIK_PATH, `${appName}.yml`),
		yamlStr,
		"utf8",
	);
};

export const getDefaultTraefikConfig = () => {
	const configObject: MainTraefikConfig = {
		global: {
			sendAnonymousUsage: false,
		},
		providers: {
			...(process.env.NODE_ENV === "development"
				? {
						docker: {
							defaultRule:
								"Host(`{{ trimPrefix `/` .Name }}.docker.localhost`)",
						},
					}
				: {
						// Nomad: services register in Consul; Traefik routes via the
						// Consul Catalog provider (not Swarm/Docker). Matches install.sh.
						consulCatalog: {
							endpoint: { address: "http://127.0.0.1:8500" },
							exposedByDefault: false,
							prefix: "traefik",
						},
					}),
			file: {
				directory: "/etc/nomploy/traefik/dynamic",
				watch: true,
			},
		},
		entryPoints: {
			web: {
				address: `:${TRAEFIK_PORT}`,
			},
			metrics: {
				address: ":8082",
			},
			websecure: {
				address: `:${TRAEFIK_SSL_PORT}`,
				http3: {
					advertisedPort: TRAEFIK_HTTP3_PORT,
				},
				...(process.env.NODE_ENV === "production" && {
					http: {
						tls: {
							certResolver: "letsencrypt",
						},
					},
				}),
			},
		},
		api: {
			insecure: true,
		},
		metrics: {
			prometheus: {
				entryPoint: "metrics",
				addEntryPointsLabels: true,
				addServicesLabels: true,
			},
		},
		...(process.env.NODE_ENV === "production" && {
			certificatesResolvers: {
				letsencrypt: {
					acme: {
						email: "test@localhost.com",
						storage: "/etc/traefik/acme.json",
						httpChallenge: {
							entryPoint: "web",
						},
					},
				},
			},
		}),
	};

	const yamlStr = stringify(configObject);

	return yamlStr;
};

export const getDefaultServerTraefikConfig = () => {
	const configObject: MainTraefikConfig = {
		providers: {
			// Nomad: route via the Consul Catalog provider, not Swarm/Docker.
			consulCatalog: {
				endpoint: { address: "http://127.0.0.1:8500" },
				exposedByDefault: false,
				prefix: "traefik",
			},
			file: {
				directory: "/etc/nomploy/traefik/dynamic",
				watch: true,
			},
		},
		entryPoints: {
			web: {
				address: `:${TRAEFIK_PORT}`,
			},
			metrics: {
				address: ":8082",
			},
			websecure: {
				address: `:${TRAEFIK_SSL_PORT}`,
				http3: {
					advertisedPort: TRAEFIK_HTTP3_PORT,
				},
				http: {
					tls: {
						certResolver: "letsencrypt",
					},
				},
			},
		},
		api: {
			insecure: true,
		},
		metrics: {
			prometheus: {
				entryPoint: "metrics",
				addEntryPointsLabels: true,
				addServicesLabels: true,
			},
		},
		certificatesResolvers: {
			letsencrypt: {
				acme: {
					email: "test@localhost.com",
					storage: "/etc/traefik/acme.json",
					httpChallenge: {
						entryPoint: "web",
					},
				},
			},
		},
	};

	const yamlStr = stringify(configObject);

	return yamlStr;
};

export const createDefaultTraefikConfig = () => {
	const { MAIN_TRAEFIK_PATH } = paths();
	const mainConfig = path.join(MAIN_TRAEFIK_PATH, "traefik.yml");
	const acmeJsonPath = path.join(MAIN_TRAEFIK_PATH, "acme.json");

	if (existsSync(acmeJsonPath)) {
		chmodSync(acmeJsonPath, "600");
	}

	// Create the traefik directory first
	mkdirSync(MAIN_TRAEFIK_PATH, { recursive: true });

	// Check if traefik.yml exists and handle the case where it might be a directory
	if (existsSync(mainConfig)) {
		const stats = statSync(mainConfig);
		if (stats.isDirectory()) {
			// If traefik.yml is a directory, remove it
			console.log("Found traefik.yml as directory, removing it...");
			rmSync(mainConfig, { recursive: true, force: true });
		} else if (stats.isFile()) {
			console.log("Main config already exists");
			return;
		}
	}

	const yamlStr = getDefaultTraefikConfig();
	writeFileSync(mainConfig, yamlStr, "utf8");
	console.log("Traefik config created successfully");
};

export const getDefaultMiddlewares = () => {
	const defaultMiddlewares = {
		http: {
			middlewares: {
				"redirect-to-https": {
					redirectScheme: {
						scheme: "https",
						permanent: true,
					},
				},
			},
		},
	};
	const yamlStr = stringify(defaultMiddlewares);
	return yamlStr;
};
export const createDefaultMiddlewares = () => {
	const { DYNAMIC_TRAEFIK_PATH } = paths();
	const middlewaresPath = path.join(DYNAMIC_TRAEFIK_PATH, "middlewares.yml");
	if (existsSync(middlewaresPath)) {
		console.log("Default middlewares already exists");
		return;
	}
	const yamlStr = getDefaultMiddlewares();
	mkdirSync(DYNAMIC_TRAEFIK_PATH, { recursive: true });
	writeFileSync(middlewaresPath, yamlStr, "utf8");
};
