"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  QuickServiceCartDto,
  QuickServiceHeldLine,
  QuickServiceHoldRef,
  QuickServiceHoldSummary,
  SaveQuickServiceHoldDto,
} from "@nodedr-restaurant/types";
import { Archive, History } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { Customer } from "@/hooks/use-customers";
import { api } from "@/lib/api";
import { formatCurrency } from "@/lib/format";
import { uuid } from "@/lib/uuid";

export interface RecalledQuickServiceCart extends QuickServiceHoldRef {
  label: string | null;
  type: QuickServiceCartDto["type"];
  lines: QuickServiceHeldLine[];
  customer: Customer | null;
}

export const quickServiceHoldsKey = (branchId: string | null) =>
  ["quick-service-holds", branchId];

export function QuickServiceHolds({
  branchId,
  cart,
  recalled,
  disabled,
  onHeld,
  onRecall,
  onCloseCart,
}: {
  branchId: string;
  cart: QuickServiceCartDto;
  recalled: (QuickServiceHoldRef & { label: string | null }) | null;
  disabled: boolean;
  onHeld: () => void;
  onRecall: (cart: RecalledQuickServiceCart) => void;
  onCloseCart: () => void;
}) {
  const [view, setView] = useState<"hold" | "recall" | "close" | null>(null);
  const [label, setLabel] = useState("");
  const saveAttempt = useRef<{ key: string; id: string; saveId: string } | null>(null);
  const queryClient = useQueryClient();
  const key = quickServiceHoldsKey(branchId);
  const path = "/orders/quick-service/holds";
  const query = `?branchId=${encodeURIComponent(branchId)}`;
  const holds = useQuery({
    queryKey: key,
    queryFn: () => api.get<QuickServiceHoldSummary[]>(`${path}${query}`),
    enabled: view === "recall",
  });
  const save = useMutation({
    mutationFn: (dto: SaveQuickServiceHoldDto) => api.put<QuickServiceHoldRef>(`${path}${query}`, dto),
    onSuccess: () => {
      saveAttempt.current = null;
      void queryClient.invalidateQueries({ queryKey: key });
      setView(null);
      onHeld();
    },
  });
  const recall = useMutation({
    mutationFn: (id: string) => api.get<RecalledQuickServiceCart>(`${path}/${encodeURIComponent(id)}${query}`),
    onSuccess: (saved) => {
      setView(null);
      onRecall(saved);
    },
    onError: () => void queryClient.invalidateQueries({ queryKey: key }),
  });
  const busy = save.isPending || recall.isPending;
  const hasItems = cart.items.length > 0;

  const holdCart = () => {
    if (!hasItems || disabled || busy) return;
    const contents = { type: cart.type, items: cart.items, customerId: cart.customerId, label: label.trim() };
    const revision = recalled?.revision ?? 0;
    const key = JSON.stringify([recalled?.id, revision, contents]);
    if (saveAttempt.current?.key !== key) {
      saveAttempt.current = { key, id: recalled?.id ?? uuid(), saveId: uuid() };
    }
    const { id, saveId } = saveAttempt.current;
    save.mutate({ id, saveId, revision, ...contents });
  };

  return (
    <>
      <div className="grid grid-cols-2 gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={!hasItems || disabled || busy}
          onClick={() => {
            save.reset();
            setLabel(recalled?.label ?? "");
            setView("hold");
          }}
        >
          <Archive aria-hidden="true" /> Hold
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={disabled || busy}
          onClick={() => {
            recall.reset();
            setView("recall");
          }}
        >
          <History aria-hidden="true" /> Recall
        </Button>
      </div>
      {recalled && (
        <div className="flex flex-wrap items-center justify-between gap-x-2 rounded-lg bg-secondary/60 px-2 text-xs">
          <span className="font-medium">{recalled.label ?? "Recalled cart"}</span>
          <Button type="button" variant="ghost" size="sm" disabled={disabled || busy} onClick={() => setView("close")}>
            Close recalled cart
          </Button>
        </div>
      )}
      <Dialog open={view !== null} onOpenChange={(open) => !open && !busy && setView(null)}>
        {view === "hold" && (
          <DialogContent showCloseButton={!busy}>
            <DialogTitle>Hold cart</DialogTitle>
            <form className="grid gap-3" onSubmit={(event) => {
              event.preventDefault();
              holdCart();
            }}>
              <Label htmlFor="quick-hold-label">Cart label (optional)</Label>
              <Input id="quick-hold-label" maxLength={60} value={label} disabled={busy} onChange={(event) => setLabel(event.target.value)} />
              {save.isError && <p role="alert" className="text-destructive">{save.error.message}</p>}
              <Button type="submit" disabled={!hasItems || disabled || busy}>
                {busy ? "Holding cart…" : "Hold cart"}
              </Button>
            </form>
          </DialogContent>
        )}
        {view === "recall" && (
          <DialogContent showCloseButton={!busy}>
            <DialogTitle>Recall held cart</DialogTitle>
            {hasItems || recalled ? <p>Hold or close the current cart before recalling another.</p> : null}
            {holds.isPending ? (
              <p role="status">Loading held carts…</p>
            ) : holds.isError ? (
              <>
                <p role="alert">{holds.error.message}</p>
                <Button type="button" onClick={() => void holds.refetch()}>Reload held carts</Button>
              </>
            ) : holds.data.length === 0 ? (
              <p>No held carts</p>
            ) : (
              <ul className="grid gap-2">
                {holds.data.map((hold) => (
                  <li key={hold.id}>
                    <button
                      type="button"
                      className="grid w-full gap-1 rounded-lg border border-border p-3 text-left hover:bg-secondary disabled:opacity-60"
                      disabled={hasItems || !!recalled || disabled || busy}
                      onClick={() => recall.mutate(hold.id)}
                    >
                      <span className="font-medium">{hold.label ?? "Held cart"}</span>
                      <span className="text-xs text-muted-foreground">
                        {hold.type === "DINE_IN" ? "Eat-in" : "Takeaway"} · {hold.itemCount} {hold.itemCount === 1 ? "item" : "items"} · {formatCurrency(hold.subtotal)}
                      </span>
                      <time dateTime={hold.updatedAt} className="text-xs text-muted-foreground">
                        {new Date(hold.updatedAt).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}
                      </time>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {recall.isError && <p role="alert" className="text-destructive">{recall.error.message}</p>}
          </DialogContent>
        )}
        {view === "close" && (
          <DialogContent>
            <DialogTitle>Close recalled cart?</DialogTitle>
            <p>Use Hold to save any edits before closing.</p>
            <Button type="button" variant="outline" onClick={() => {
              setView(null);
              onCloseCart();
            }}>
              Close cart
            </Button>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
