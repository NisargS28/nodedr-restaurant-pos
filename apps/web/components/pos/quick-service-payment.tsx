"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Banknote, CreditCard, QrCode } from "lucide-react";
import {
  quickServiceCheckoutSchema,
  type QuickServiceCartDto,
  type QuickServiceCheckoutDto,
} from "@nodedr-restaurant/types";
import { useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { CheckoutResult } from "@/hooks/use-orders";
import { useDisplaySettings } from "@/hooks/use-settings";
import { api, ApiError } from "@/lib/api";
import { parseMoney, planPayment } from "@/lib/bill";
import { formatCurrency } from "@/lib/format";
import { buildUpiUri } from "@/lib/upi";
import { uuid } from "@/lib/uuid";

const methods = [
  { value: "CASH", label: "Cash", Icon: Banknote },
  { value: "CARD", label: "Card", Icon: CreditCard },
  { value: "UPI", label: "UPI", Icon: QrCode },
] as const;

type Tender = (typeof methods)[number];

export function quickPaymentStorageKey(branchId: string, userId: string) {
  return `pos.quick-service.payment:${branchId}:${userId}`;
}

export function QuickServicePayment({
  branchId, userId, cart, onPaid, onFullCheckout, fullCheckoutPending,
}: {
  branchId: string;
  userId: string;
  cart: QuickServiceCartDto;
  onPaid: (result: CheckoutResult, method: Tender["value"]) => void;
  onFullCheckout: () => void;
  fullCheckoutPending: boolean;
}) {
  const storageKey = quickPaymentStorageKey(branchId, userId);
  const [pending, setPending] = useState<QuickServiceCheckoutDto | null>(() => {
    try {
      const saved = quickServiceCheckoutSchema.safeParse(JSON.parse(sessionStorage.getItem(storageKey) ?? "null"));
      return saved.success ? saved.data : null;
    } catch {
      return null;
    }
  });
  const [tender, setTender] = useState<{ method: Tender; requestId: string } | null>(null);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const queryClient = useQueryClient();
  const route = "/orders/quick-service";
  const query = `?branchId=${encodeURIComponent(branchId)}`;
  const preview = useQuery({
    queryKey: ["quick-service", "quote", branchId, cart],
    queryFn: () => api.post<{ totalDue: number }>(`${route}/preview${query}`, cart),
    enabled: !!tender && !pending,
    retry: false,
  });
  const checkout = useMutation({
    mutationFn: (dto: QuickServiceCheckoutDto) =>
      api.post<CheckoutResult>(`${route}/checkout${query}`, dto),
  });

  async function recordPayment(dto: QuickServiceCheckoutDto) {
    if (inFlight.current) return;
    inFlight.current = true;
    setError("");
    try {
      // Save before sending, so an interrupted response can be retried with
      // the same request ID even after a register refresh.
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(dto));
      } catch {
        setError("Could not save the payment attempt. Check this browser’s storage settings.");
        return;
      }
      setPending(dto);
      const result = await checkout.mutateAsync(dto);
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
      void queryClient.invalidateQueries({ queryKey: ["kds"] });
      void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      onPaid(result, dto.method);
    } catch (err) {
      if (err instanceof ApiError && [400, 409, 422].includes(err.status)) {
        sessionStorage.removeItem(storageKey);
        setPending(null);
        setError(err.message);
        void preview.refetch();
      } else {
        setError("Payment status is uncertain. Retry the same payment to recover the result.");
      }
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <>
      <div className="grid grid-cols-3 gap-2">
        {methods.map((method) => (
          <Button
            key={method.value}
            type="button"
            variant={method.value === "CASH" ? "default" : "outline"}
            className="h-11"
            disabled={!cart.items.length || !!pending || fullCheckoutPending}
            onClick={() => {
              setError("");
              setTender({ method, requestId: uuid() });
            }}
          >
            <method.Icon aria-hidden="true" />
            {method.label}
          </Button>
        ))}
      </div>
      <Button
        type="button"
        variant="ghost"
        disabled={!cart.items.length || !!pending || fullCheckoutPending}
        onClick={onFullCheckout}
      >
        {fullCheckoutPending ? "Sending to kitchen…" : "Send to kitchen & open full checkout"}
      </Button>
      <Dialog
        open={!!tender || !!pending}
        onOpenChange={(open) => {
          if (!open && !pending && !checkout.isPending) setTender(null);
        }}
      >
        <DialogContent showCloseButton={!pending}>
          <DialogTitle>{pending ? "Recover payment" : `${tender?.method.label ?? ""} payment`}</DialogTitle>
          {pending ? (
            <>
              <p>{formatCurrency(pending.totalDue)} · {methods.find((m) => m.value === pending.method)?.label}</p>
              <Button disabled={checkout.isPending} onClick={() => void recordPayment(pending)}>
                {checkout.isPending ? "Recording payment…" : "Retry same payment"}
              </Button>
            </>
          ) : tender && preview.data ? (
            <TenderForm
              key={`${tender.requestId}:${preview.data.totalDue}`}
              branchId={branchId}
              tender={tender}
              total={preview.data.totalDue}
              busy={preview.isFetching || checkout.isPending}
              onConfirm={(payment) => void recordPayment({ ...cart, ...payment })}
            />
          ) : preview.isError ? (
            <>
              <p role="alert">{preview.error.message}</p>
              <Button onClick={() => void preview.refetch()}>Retry price check</Button>
            </>
          ) : <p role="status">Checking total…</p>}
          {error && <p className="text-destructive" role="alert">{error}</p>}
        </DialogContent>
      </Dialog>
    </>
  );
}

function TenderForm({
  branchId, tender, total, busy, onConfirm,
}: {
  branchId: string;
  tender: { method: Tender; requestId: string };
  total: number;
  busy: boolean;
  onConfirm: (payment: Omit<QuickServiceCheckoutDto, keyof QuickServiceCartDto>) => void;
}) {
  const method = tender.method.value;
  const cash = method === "CASH";
  const [amount, setAmount] = useState(total.toFixed(2));
  const [reference, setReference] = useState("");
  const { data: settings } = useDisplaySettings(branchId);
  const upiVpa = settings?.restaurant.upiVpa;
  const upiUri = method === "UPI" && upiVpa && total > 0
    ? buildUpiUri({
        vpa: upiVpa,
        name: settings.restaurant.upiPayeeName || settings.restaurant.name,
        amount: total,
        ref: tender.requestId.replaceAll("-", ""),
      })
    : null;
  const plan = planPayment({ remaining: total, entered: cash ? parseMoney(amount) : null, method });
  const canConfirm = !busy && plan.valid && !plan.partial && (total > 0 || Number(amount) === 0);

  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canConfirm) return;
        onConfirm({
          requestId: tender.requestId,
          method,
          totalDue: total,
          cashReceived: cash ? parseMoney(amount) ?? total : undefined,
          reference: reference.trim() || undefined,
        });
      }}
    >
      <div className="flex items-center justify-between gap-3">
        <span>Amount due</span>
        <strong className="text-xl tabular-nums">{formatCurrency(total)}</strong>
      </div>
      {cash && (
        <>
          <Label htmlFor="quick-cash-received">Cash received</Label>
          <Input id="quick-cash-received" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <p aria-live="polite" className="text-muted-foreground">
            {plan.balanceAfter > 0
              ? `Still due ${formatCurrency(plan.balanceAfter)}`
              : `Change ${formatCurrency(plan.change)}`}
          </p>
        </>
      )}
      {upiUri && <QRCodeSVG className="mx-auto rounded-md border-8 border-white bg-white" value={upiUri} size={144} />}
      {!cash && total > 0 && <p>Verify the payment before recording it.</p>}
      <Label htmlFor="quick-tender-reference">{cash ? "Note (optional)" : "Payment reference (optional)"}</Label>
      <Input id="quick-tender-reference" maxLength={200} value={reference} onChange={(e) => setReference(e.target.value)} />
      <Button type="submit" className="h-11" disabled={!canConfirm}>
        {total === 0 ? "Complete order" : "Record payment"}
      </Button>
    </form>
  );
}
