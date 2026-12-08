import { Eraser } from "lucide-react";
import { toast } from "sonner";
import { DialogAction } from "@/components/shared/dialog-action";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { api, type RouterOutputs } from "@/utils/api";

export type CertRow = RouterOutputs["nomad"]["getLoadBalancerCerts"][number];

/** Short resolver label: letsencrypt → HTTP-01, letsencrypt-<x> → DNS-01 (x). */
export const resolverLabel = (r: string) =>
	r === "letsencrypt"
		? "HTTP-01"
		: r === "letsencrypt-dns"
			? "DNS-01"
			: r.startsWith("letsencrypt-")
				? `DNS-01 · ${r.slice("letsencrypt-".length)}`
				: r;

const Hint = ({
	children,
	tip,
}: {
	children: React.ReactNode;
	tip: string;
}) => (
	<TooltipProvider delayDuration={150}>
		<Tooltip>
			<TooltipTrigger asChild>
				<span>{children}</span>
			</TooltipTrigger>
			<TooltipContent className="max-w-xs">{tip}</TooltipContent>
		</Tooltip>
	</TooltipProvider>
);

/** Resolver + stale / redeploy / unrouted badges for one cert. */
export const CertStatusBadges = ({ c }: { c: CertRow }) => (
	<div className="flex flex-wrap items-center gap-1">
		<Badge variant="outline" className="font-normal text-muted-foreground">
			{resolverLabel(c.resolver)}
		</Badge>
		{c.superseded ? (
			<Hint tip="A newer cert for this domain exists under another resolver — this old copy is no longer served or needed. It just counts down; “Clean up” removes it.">
				<Badge variant="outline" className="text-muted-foreground">
					old duplicate
				</Badge>
			</Hint>
		) : c.needsRedeploy ? (
			<Hint tip="Issued via HTTP-01, which can't renew behind the HA pool. In the domain's settings set Challenge to Automatic or DNS-01, then redeploy the service.">
				<Badge
					variant="outline"
					className="border-destructive/40 text-destructive"
				>
					HTTP-01 stuck
				</Badge>
			</Hint>
		) : c.stale ? (
			<Hint tip="No live router uses this domain any more and its renewal is stuck. Safe to remove with “Clean up”.">
				<Badge variant="outline" className="text-muted-foreground">
					unused
				</Badge>
			</Hint>
		) : c.inUse === false ? (
			<Badge variant="outline" className="text-muted-foreground">
				unused
			</Badge>
		) : null}
	</div>
);

/** Drops stale entries from the hub's acme.json (admin only). */
export const PruneStaleCertsButton = ({
	certs,
	onDone,
}: {
	certs: CertRow[];
	onDone?: () => void;
}) => {
	const prune = api.nomad.pruneLoadBalancerCerts.useMutation();
	const stale = certs.filter((c) => c.stale);
	if (stale.length === 0) return null;
	return (
		<DialogAction
			title={`Remove ${stale.length} stale certificate(s)?`}
			description={
				<span className="flex flex-col gap-2 text-sm">
					<span>
						These entries are old duplicates or domains no longer routed — they
						aren't served and their renewal keeps failing:
					</span>
					<span className="flex max-h-40 flex-col overflow-auto pl-2 font-mono text-xs">
						{stale.map((c) => (
							<span key={`${c.resolver}/${c.domain}`}>
								{"• "}
								{c.domain} ({resolverLabel(c.resolver)}, {c.daysLeft}d)
							</span>
						))}
					</span>
					<span>
						The hub Traefik restarts for a few seconds (the HA pool keeps
						serving). A backup of acme.json is kept next to it.
					</span>
				</span>
			}
			type="default"
			onClick={async () => {
				await prune
					.mutateAsync()
					.then((r) => {
						toast.success(`Removed ${r.removed.length} stale cert(s)`, {
							description: r.backup ? `Backup: ${r.backup}` : undefined,
						});
						onDone?.();
					})
					.catch((e) =>
						toast.error("Cleanup failed", { description: e.message }),
					);
			}}
		>
			<Button size="sm" variant="outline" isLoading={prune.isPending}>
				<Eraser className="size-4" />
				Clean up {stale.length} stale
			</Button>
		</DialogAction>
	);
};
