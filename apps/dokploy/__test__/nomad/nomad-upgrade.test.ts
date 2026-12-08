import { beforeEach, describe, expect, it, vi } from "vitest";

// The hub upgrade runs the script on the host through a privileged helper
// container; assert the docker invocation rather than running it.
const execFileAsync = vi.fn();
vi.mock("@nomploy/server/utils/process/execAsync", () => ({
	execFileAsync: (command: string, args: string[]) =>
		execFileAsync(command, args),
}));

import {
	NOMAD_UPGRADE_SCRIPT,
	parseNomadUpgradeOutput,
	runOnControlPlaneHost,
} from "@nomploy/server/setup/nomad-upgrade";

describe("control-plane Nomad upgrade", () => {
	beforeEach(() => {
		execFileAsync.mockReset();
		execFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
	});

	it("enters the host's namespaces from a privileged host-PID container", async () => {
		await runOnControlPlaneHost(NOMAD_UPGRADE_SCRIPT);
		const [command, args] = execFileAsync.mock.calls[0] ?? [];
		expect(command).toBe("docker");
		expect(args).toEqual(
			expect.arrayContaining(["run", "--rm", "--privileged", "--pid=host"]),
		);
		const nsenter = args.indexOf("nsenter");
		expect(nsenter).toBeGreaterThan(0);
		expect(args.slice(nsenter, nsenter + 3)).toEqual([
			"nsenter",
			"--target",
			"1",
		]);
		// The script is passed as one argv entry, not interpolated into a shell line.
		expect(args.at(-1)).toBe(NOMAD_UPGRADE_SCRIPT);
		expect(args.slice(-3, -1)).toEqual(["sh", "-c"]);
	});

	it("restarts Nomad only when the package version changed", () => {
		expect(NOMAD_UPGRADE_SCRIPT).toMatch(
			/if \[ "\$before" != "\$after" \]; then\n\s+systemctl restart nomad/,
		);
	});

	it("parses the script's outcome line", () => {
		expect(
			parseNomadUpgradeOutput(
				"Reading package lists...\nUPGRADED nomad 2.1.0-1 -> 2.1.1-1 (agent restarted)\n",
			),
		).toMatchObject({ changed: true });
		expect(
			parseNomadUpgradeOutput("NOOP nomad already at 2.1.1-1 (no restart)\n"),
		).toMatchObject({ changed: false });
	});
});
