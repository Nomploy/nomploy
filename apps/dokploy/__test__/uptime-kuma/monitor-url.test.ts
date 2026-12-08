import { normalizeMonitorUrl } from "@nomploy/server/services/uptime-kuma-url";
import { describe, expect, it } from "vitest";

describe("normalizeMonitorUrl", () => {
	it.each([
		["https://www.foo.com/health", "foo.com"],
		["http://foo.com", "foo.com"],
		["https://www.foo.com:8443/health?check=1", "foo.com:8443"],
		["www.foo.com/health", "foo.com"],
	])("normalizes %s to %s", (url, normalized) => {
		expect(normalizeMonitorUrl(url)).toBe(normalized);
	});
});
