"use client";

import * as React from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export interface ConfirmActionOptions {
  title?: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: "default" | "destructive";
}

export interface PromptActionOptions {
  title?: string;
  description?: string;
  label?: string;
  placeholder?: string;
  defaultValue?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  required?: boolean;
}

type ConfirmRequest = {
  id: number;
  kind: "confirm";
  options: ConfirmActionOptions;
  resolve: (value: boolean) => void;
};

type PromptRequest = {
  id: number;
  kind: "prompt";
  options: PromptActionOptions;
  resolve: (value: string | null) => void;
};

type DialogRequest = ConfirmRequest | PromptRequest;

type HostListener = (request: DialogRequest) => void;

let nextRequestId = 1;
const hostListeners = new Set<HostListener>();

/**
 * Abre um diálogo de confirmação acessível substituindo `window.confirm`.
 * Retorna `true` ao confirmar e `false` ao cancelar ou fechar com ESC.
 */
export function confirmAction(
  options: ConfirmActionOptions | string
): Promise<boolean> {
  const normalized: ConfirmActionOptions =
    typeof options === "string" ? { description: options } : options;

  if (hostListeners.size === 0) {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    const request: ConfirmRequest = {
      id: nextRequestId++,
      kind: "confirm",
      options: normalized,
      resolve,
    };
    const [listener] = Array.from(hostListeners);
    listener(request);
  });
}

/**
 * Abre um diálogo de entrada acessível substituindo `window.prompt`.
 * Retorna o texto digitado ao confirmar e `null` ao cancelar ou fechar com ESC.
 */
export function promptAction(
  options: PromptActionOptions | string
): Promise<string | null> {
  const normalized: PromptActionOptions =
    typeof options === "string" ? { title: options } : options;

  if (hostListeners.size === 0) {
    return Promise.resolve(null);
  }

  return new Promise<string | null>((resolve) => {
    const request: PromptRequest = {
      id: nextRequestId++,
      kind: "prompt",
      options: normalized,
      resolve,
    };
    const [listener] = Array.from(hostListeners);
    listener(request);
  });
}

/**
 * Formulário de prompt isolado por `key={request.id}` para inicializar o valor padrão
 * sem sincronização via `useEffect`.
 */
function PromptDialogForm({
  request,
  onSettle,
}: {
  request: PromptRequest;
  onSettle: (result: string | null) => void;
}) {
  const [promptValue, setPromptValue] = React.useState(
    request.options.defaultValue ?? ""
  );
  const [promptError, setPromptError] = React.useState<string | null>(null);

  const {
    title = "Informação necessária",
    description,
    label,
    placeholder,
    confirmLabel = "Confirmar",
    cancelLabel = "Cancelar",
    required = false,
  } = request.options;

  const handlePromptSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (required && !promptValue.trim()) {
      setPromptError("Preencha este campo para continuar.");
      return;
    }
    onSettle(promptValue);
  };

  return (
    <form onSubmit={handlePromptSubmit} className="grid gap-4">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {description && (
          <DialogDescription className="whitespace-pre-line">
            {description}
          </DialogDescription>
        )}
      </DialogHeader>
      <div className="grid gap-2">
        {label && <Label htmlFor="confirm-dialog-prompt-input">{label}</Label>}
        <Input
          id="confirm-dialog-prompt-input"
          value={promptValue}
          onChange={(e) => {
            setPromptValue(e.target.value);
            if (promptError) setPromptError(null);
          }}
          placeholder={placeholder}
          aria-invalid={Boolean(promptError)}
          autoFocus
        />
        {promptError && (
          <p role="alert" className="text-xs text-destructive">
            {promptError}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={() => onSettle(null)}
        >
          {cancelLabel}
        </Button>
        <Button type="submit">{confirmLabel}</Button>
      </DialogFooter>
    </form>
  );
}

/**
 * Host global montado no `RootLayout` para renderizar confirmações e prompts
 * acionados por `confirmAction` e `promptAction`.
 */
export function ConfirmDialogHost(): React.JSX.Element | null {
  const [queue, setQueue] = React.useState<DialogRequest[]>([]);
  const settledIdsRef = React.useRef<Set<number>>(new Set());
  const queueRef = React.useRef<DialogRequest[]>([]);

  React.useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  React.useEffect(() => {
    const settledIds = settledIdsRef.current;
    const onRequest: HostListener = (request) => {
      setQueue((prev) => [...prev, request]);
    };
    hostListeners.add(onRequest);
    return () => {
      hostListeners.delete(onRequest);
      for (const req of queueRef.current) {
        if (!settledIds.has(req.id)) {
          settledIds.add(req.id);
          if (req.kind === "confirm") req.resolve(false);
          else req.resolve(null);
        }
      }
    };
  }, []);

  const active = queue[0] ?? null;

  const settleActive = React.useCallback(
    (result: boolean | string | null) => {
      if (!active) return;
      if (!settledIdsRef.current.has(active.id)) {
        settledIdsRef.current.add(active.id);
        if (active.kind === "confirm") {
          active.resolve(Boolean(result));
        } else {
          active.resolve(typeof result === "string" ? result : null);
        }
      }
      setQueue((prev) => prev.filter((item) => item.id !== active.id));
    },
    [active]
  );

  if (!active) {
    return null;
  }

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      settleActive(active.kind === "confirm" ? false : null);
    }
  };

  if (active.kind === "confirm") {
    const {
      title = "Confirmar ação",
      description,
      confirmLabel = "Confirmar",
      cancelLabel = "Cancelar",
      variant = "default",
    } = active.options;

    return (
      <Dialog open onOpenChange={handleOpenChange}>
        <DialogContent showCloseButton={false} className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className="whitespace-pre-line">
              {description}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => settleActive(false)}
            >
              {cancelLabel}
            </Button>
            <Button
              type="button"
              variant={variant === "destructive" ? "destructive" : "default"}
              onClick={() => settleActive(true)}
              autoFocus
            >
              {confirmLabel}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <PromptDialogForm
          key={active.id}
          request={active}
          onSettle={settleActive}
        />
      </DialogContent>
    </Dialog>
  );
}
