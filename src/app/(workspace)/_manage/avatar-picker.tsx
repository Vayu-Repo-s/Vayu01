"use client";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { Camera, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { acceptedAvatars, avatarSource, isPhoto, prepareAvatar, uploadAvatar } from "./avatar";
import { api } from "./shared";

export function Portrait({ url, size = "md" }: { url: string | null; size?: "md" | "lg" }) {
  const src = avatarSource(url);
  const box = size === "lg" ? "size-20" : "size-11";
  const iconSize = size === "lg" ? 30 : 20;
  return (
    <span
      className={`relative grid ${box} shrink-0 place-items-center overflow-hidden rounded-full bg-primary text-primary-foreground`}
    >
      <UserRound aria-hidden size={iconSize} />
      {src && (
        // Private avatars need the browser session cookie.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={src}
          alt=""
          src={src}
          referrerPolicy="no-referrer"
          loading="lazy"
          className="absolute inset-0 size-full object-cover"
          onError={(e) => {
            e.currentTarget.hidden = true;
          }}
        />
      )}
    </span>
  );
}

export type AvatarHandle = { resolve: () => Promise<string | null> };

export function AvatarPicker({
  base,
  original,
  centered = false,
  ref,
}: {
  base: string;
  original: string | null;
  centered?: boolean;
  ref: Ref<AvatarHandle>;
}) {
  const [selection, setSelection] = useState<File | null | undefined>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const preview = useRef<HTMLCanvasElement>(null);
  const saved = useRef<{ file: File; url: string } | null>(null);
  const serial = useRef(0);
  useImperativeHandle(
    ref,
    () => ({
      async resolve() {
        if (selection === undefined) return original;
        if (selection === null) return null;
        if (saved.current?.file === selection) return saved.current.url;
        const url = await uploadAvatar(base, selection, (url, form) =>
          api<{ avatar_url: string }>(url, "POST", form),
        );
        saved.current = { file: selection, url };
        return url;
      },
    }),
    [selection, original, base],
  );

  useEffect(() => {
    if (!selection) return;
    const url = URL.createObjectURL(selection);
    const image = new Image();
    const canvas = preview.current;
    image.onload = () => {
      const context = canvas?.getContext("2d");
      context?.clearRect(0, 0, 96, 96);
      context?.drawImage(image, 0, 0, 96, 96);
    };
    image.src = url;
    return () => {
      image.onload = null;
      URL.revokeObjectURL(url);
    };
  }, [selection]);

  function clear(next: null | undefined) {
    serial.current++;
    setPending(false);
    setSelection(next);
    setError("");
    if (input.current) {
      input.current.value = "";
      input.current.setCustomValidity("");
    }
  }

  const hasPhoto = Boolean(selection || (isPhoto(original) && selection !== null));
  const photoLabel = pending ? "Preparing…" : hasPhoto ? "Change photo" : "Upload photo";

  return (
    <div className={centered ? "flex flex-col items-center gap-2 text-center" : "flex flex-col gap-2"}>
      {!centered && <span className="text-sm font-medium">Avatar (optional)</span>}
      <div className={centered ? "flex flex-col items-center gap-2" : "flex flex-wrap items-center gap-2"}>
        <label
          className={
            centered
              ? "flex cursor-pointer flex-col items-center gap-3 rounded-xl p-1 outline-none focus-within:ring-2 focus-within:ring-ring"
              : "flex cursor-pointer items-center gap-3 rounded-lg focus-within:ring-2 focus-within:ring-ring"
          }
        >
          <input
            ref={input}
            className="sr-only"
            type="file"
            aria-label="Choose editor avatar"
            accept={acceptedAvatars}
            onChange={async (event) => {
              const field = event.currentTarget;
              const file = field.files?.[0];
              if (!file) return;
              const id = ++serial.current;
              setError("");
              setPending(true);
              field.setCustomValidity("Preparing your avatar…");
              try {
                const png = await prepareAvatar(file);
                if (serial.current !== id) return;
                setSelection(png);
                field.setCustomValidity("");
              } catch (e) {
                if (serial.current !== id) return;
                const message = e instanceof Error ? e.message : "Choose another image.";
                field.value = "";
                field.setCustomValidity(message);
                setError(message);
              } finally {
                if (serial.current === id) setPending(false);
              }
            }}
          />
          {selection ? (
            <canvas
              ref={preview}
              width={96}
              height={96}
              className={centered ? "size-20 rounded-full bg-muted" : "size-11 rounded-full bg-muted"}
            />
          ) : (
            <Portrait url={selection === null ? null : original} size={centered ? "lg" : "md"} />
          )}
          <span
            className={
              centered
                ? "inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-3.5 py-1.5 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-muted/50"
                : "flex items-center gap-1 text-sm font-medium text-primary"
            }
          >
            <Camera size={centered ? 14 : 16} aria-hidden />
            {photoLabel}
          </span>
        </label>
        {selection !== undefined || error || pending ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => clear(undefined)}>
            Undo
          </Button>
        ) : (
          original && (
            <Button type="button" size="sm" variant="ghost" onClick={() => clear(null)}>
              {isPhoto(original) ? "Use generated avatar" : "Regenerate avatar"}
            </Button>
          )
        )}
      </div>
      <p className="text-xs text-muted-foreground">PNG, SVG or JPEG · Up to 5 MB</p>
      <p className="text-xs text-muted-foreground" aria-live="polite">
        {selection === null
          ? "A new generated avatar is assigned when you save."
          : !original && !selection && "Without a photo, an avatar is generated."}
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
