import {
	type AcmeFile,
	analyzeAcme,
	extractRuleHosts,
	isStaleCert,
	removeAcmeCerts,
} from "@nomploy/server/setup/acme-certs";
import { describe, expect, it } from "vitest";

const DAY = 86400_000;
const NOW = Date.UTC(2026, 11, 8);
// Fake "certificate" payloads encode their own expiry so no real X.509 is needed.
const cert = (days: number) => `exp:${NOW + days * DAY}`;
const notAfterOf = (b64: string) => new Date(Number(b64.slice(4)));
const entry = (main: string, days: number) => ({
	domain: { main },
	certificate: cert(days),
	key: "k",
	Store: "default",
});

const acme: AcmeFile = {
	letsencrypt: {
		Account: { Email: "x" },
		Certificates: [
			entry("app.example.com", 6), // re-issued under DNS-01 → superseded
			entry("old.example.com", 6), // nothing routes it any more → stale
			entry("http.example.com", 6), // still routed, still HTTP-01 → keep
		],
	},
	"letsencrypt-dns": {
		Account: { Email: "x" },
		Certificates: [entry("app.example.com", 80), entry("*.wild.io", 10)],
	},
};

describe("acme cert analysis", () => {
	const certs = analyzeAcme(acme, notAfterOf);
	const find = (r: string, d: string) =>
		certs.find((c) => c.resolver === r && c.domain === d);

	it("marks the older duplicate of a domain as superseded", () => {
		expect(find("letsencrypt", "app.example.com")?.superseded).toBe(true);
		expect(find("letsencrypt-dns", "app.example.com")?.superseded).toBe(false);
		expect(find("letsencrypt", "http.example.com")?.superseded).toBe(false);
	});

	it("flags superseded + unrouted-and-stuck certs as stale, keeps routed ones", () => {
		const live = new Set(["app.example.com", "http.example.com", "a.wild.io"]);
		const stale = certs
			.filter((c) => isStaleCert(c, live, NOW))
			.map((c) => `${c.resolver}/${c.domain}`);
		expect(stale).toEqual([
			"letsencrypt/app.example.com",
			"letsencrypt/old.example.com",
		]);
	});

	it("never treats unknown routing as unused", () => {
		const stale = certs.filter((c) => isStaleCert(c, null, NOW));
		expect(stale.map((c) => c.domain)).toEqual(["app.example.com"]);
	});

	it("removes exactly the dropped entries and keeps accounts", () => {
		const drop = certs.filter((c) => c.superseded);
		const next = removeAcmeCerts(acme, drop);
		expect(next.letsencrypt?.Account).toEqual({ Email: "x" });
		expect(next.letsencrypt?.Certificates?.map((c) => c.domain?.main)).toEqual([
			"old.example.com",
			"http.example.com",
		]);
		expect(next["letsencrypt-dns"]?.Certificates).toHaveLength(2);
	});
});

describe("extractRuleHosts", () => {
	it("reads Host and HostSNI rules from tags and yaml", () => {
		const text = [
			"traefik.http.routers.a.rule=Host(`A.example.com`) && PathPrefix(`/x`)",
			"rule: Host(`b.example.com`, `c.example.com`)",
			"traefik.tcp.routers.d.rule=HostSNI(`d.example.com`)",
			"traefik.tcp.routers.e.rule=HostSNI(`*`)",
		].join("\n");
		expect(extractRuleHosts(text)).toEqual([
			"a.example.com",
			"b.example.com",
			"c.example.com",
			"d.example.com",
		]);
	});
});
