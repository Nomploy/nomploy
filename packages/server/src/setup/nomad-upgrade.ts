import { execFileAsync } from "../utils/process/execAsync";

/**
 * Upgrade the host's Nomad package and restart the agent ONLY if apt actually
 * upgraded it, so running it with nothing newer available is a safe no-op (no
 * gratuitous scheduler restart). Prints `UPGRADED …` or `NOOP …` as its last line.
 * `systemctl restart nomad` hands raft leadership off gracefully and running
 * allocations reattach, so it's safe on a server (even the leader).
 */
export const NOMAD_UPGRADE_SCRIPT = `set -e
before=$(dpkg-query -W -f='\${Version}' nomad 2>/dev/null || echo none)
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y --only-upgrade nomad
after=$(dpkg-query -W -f='\${Version}' nomad 2>/dev/null || echo none)
if [ "$before" != "$after" ]; then
  systemctl restart nomad
  echo "UPGRADED nomad $before -> $after (agent restarted)"
else
  echo "NOOP nomad already at $after (no restart)"
fi`;

// Debian ships util-linux (nsenter) as an essential package, so the slim image
// is enough to enter the host's namespaces.
const HOST_HELPER_IMAGE = "debian:bookworm-slim";

/**
 * Run a shell script directly on the control-plane host. The panel runs on the hub
 * as a privileged Nomad job with the host's Docker socket, but inside its own
 * mount/PID namespaces, so it can't reach the host's apt/systemd. A short-lived
 * privileged helper container in the host PID namespace `nsenter`s PID 1 and runs
 * the script as the host. It's a plain Docker container (not a Nomad alloc), so
 * restarting the Nomad agent from it doesn't kill it mid-script.
 */
export const runOnControlPlaneHost = (script: string) =>
	execFileAsync("docker", [
		"run",
		"--rm",
		"--privileged",
		"--pid=host",
		"--net=host",
		"--name",
		`nomploy-host-exec-${Date.now()}`,
		HOST_HELPER_IMAGE,
		"nsenter",
		"--target",
		"1",
		"--mount",
		"--uts",
		"--ipc",
		"--net",
		"--pid",
		"--",
		"sh",
		"-c",
		script,
	]);

/** Outcome of a Nomad upgrade run, parsed from the script's last line. */
export const parseNomadUpgradeOutput = (stdout: string, stderr = "") => {
	const output = `${stdout}${stderr}`.trim();
	return {
		changed: /^UPGRADED/m.test(output),
		output: output.slice(-4000),
	};
};
