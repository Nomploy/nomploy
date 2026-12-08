import { X509Certificate } from "node:crypto";

/**
 * Pure helpers over Traefik's on-disk acme.json.
 *
 * acme.json holds one section per cert resolver (`letsencrypt`,
 * `letsencrypt-dns`, `letsencrypt-cloudflare`, …). When a domain moves from the
 * HTTP-01 resolver to a DNS-01 one (the HA pool forces that), Traefik issues a
 * fresh cert under the new resolver but never drops the old entry — it keeps
 * trying to renew it via HTTP-01, which can't work behind the pool, so the old
 * entry counts down to expiry. Same for domains that are no longer routed at
 * all. These helpers spot such stale entries and prune them.
 */

export type AcmeCertEntry = {
	domain?: { main?: string; sans?: string[] | null };
	certificate?: string;
	key?: string;
	Store?: string;
};

export type AcmeFile = Record<
	string,
	{ Account?: unknown; Certificates?: AcmeCertEntry[] | null } | null
>;

export type AcmeCertInfo = {
	resolver: string;
	/** Index in the resolver's Certificates array. */
	index: number;
	domain: string;
	sans: string[];
	notAfter: Date | null;
	certificate: string;
	key: string;
	/** Another resolver holds a cert for the same domain that expires later. */
	superseded: boolean;
};

const parseNotAfter = (certificateB64: string): Date | null => {
	try {
		const pem = Buffer.from(certificateB64, "base64").toString("utf8");
		const d = new Date(new X509Certificate(pem).validTo);
		return Number.isNaN(d.getTime()) ? null : d;
	} catch {
		return null;
	}
};

/** Flatten acme.json into one record per cert and mark superseded duplicates. */
export const analyzeAcme = (
	acme: AcmeFile,
	notAfterOf: (certificateB64: string) => Date | null = parseNotAfter,
): AcmeCertInfo[] => {
	const out: AcmeCertInfo[] = [];
	for (const [resolver, section] of Object.entries(acme ?? {})) {
		(section?.Certificates ?? []).forEach((c, index) => {
			if (!c?.certificate || !c?.key) return;
			const notAfter = notAfterOf(c.certificate);
			out.push({
				resolver,
				index,
				domain: (c.domain?.main ?? "").toLowerCase(),
				sans: (c.domain?.sans ?? []).map((s) => s.toLowerCase()),
				notAfter,
				certificate: c.certificate,
				key: c.key,
				superseded: false,
			});
		});
	}
	// Per domain, the cert expiring last wins; every other copy is superseded.
	const best = new Map<string, AcmeCertInfo>();
	const t = (c: AcmeCertInfo) => c.notAfter?.getTime() ?? -1;
	for (const c of out) {
		if (!c.domain) continue;
		const cur = best.get(c.domain);
		if (!cur || t(c) > t(cur)) best.set(c.domain, c);
	}
	for (const c of out) {
		if (c.domain && best.get(c.domain) !== c) c.superseded = true;
	}
	return out;
};

/** Days until expiry (floored); -Infinity-ish when unparseable. */
export const daysLeftOf = (c: AcmeCertInfo, now = Date.now()): number =>
	c.notAfter
		? Math.floor((c.notAfter.getTime() - now) / 86400_000)
		: Number.NEGATIVE_INFINITY;

/** Traefik renews 30 days before expiry; below this a renewal is stuck. */
export const RENEWAL_WINDOW_DAYS = 30;

/**
 * Whether a cert entry is dead weight that's safe to drop:
 *  - superseded by a newer cert for the same domain (always safe), or
 *  - not routed by any live router AND already past the renewal window (its
 *    renewal is failing; if the domain comes back Traefik just re-issues).
 * `liveHosts` null = couldn't determine routing → only superseded are stale.
 */
export const isStaleCert = (
	c: AcmeCertInfo,
	liveHosts: Set<string> | null,
	now = Date.now(),
): boolean => {
	if (c.superseded) return true;
	if (!liveHosts) return false;
	const used = [c.domain, ...c.sans].some((h) => hostIsLive(h, liveHosts));
	return !used && daysLeftOf(c, now) < RENEWAL_WINDOW_DAYS;
};

/** Exact match, or a wildcard cert (`*.x`) covering any live host. */
export const hostIsLive = (host: string, liveHosts: Set<string>): boolean => {
	if (!host) return false;
	if (liveHosts.has(host)) return true;
	if (host.startsWith("*.")) {
		const suffix = host.slice(1); // ".x"
		for (const h of liveHosts) if (h.endsWith(suffix)) return true;
	}
	return false;
};

/** Return a copy of acme.json without the given entries. */
export const removeAcmeCerts = (
	acme: AcmeFile,
	drop: Pick<AcmeCertInfo, "resolver" | "index">[],
): AcmeFile => {
	const byResolver = new Map<string, Set<number>>();
	for (const d of drop) {
		if (!byResolver.has(d.resolver)) byResolver.set(d.resolver, new Set());
		byResolver.get(d.resolver)?.add(d.index);
	}
	const next: AcmeFile = {};
	for (const [resolver, section] of Object.entries(acme ?? {})) {
		const idx = byResolver.get(resolver);
		if (!section || !idx) {
			next[resolver] = section;
			continue;
		}
		next[resolver] = {
			...section,
			Certificates: (section.Certificates ?? []).filter((_, i) => !idx.has(i)),
		};
	}
	return next;
};

/** Hosts in Traefik rule strings: Host(`a`, `b`) / HostSNI(`c`). */
export const extractRuleHosts = (text: string): string[] => {
	const hosts: string[] = [];
	for (const m of text.matchAll(/Host(?:SNI)?\(([^)]*)\)/g)) {
		for (const q of (m[1] ?? "").matchAll(/[`"']([^`"']+)[`"']/g)) {
			const h = (q[1] ?? "").trim().toLowerCase();
			if (h && h !== "*") hosts.push(h);
		}
	}
	return hosts;
};
