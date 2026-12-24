"use client";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { Camera, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isPeepPath } from "@/lib/avatars/peeps";
import { acceptedAvatars, isPhoto, prepareAvatar, privateAvatar } from "../_manage/avatar";
import { useFocusReturn } from "../_manage/confirm-focus";
import { api, useAction } from "../_manage/shared";
import { createRequestFocus } from "./request-focus";

// Module scope: it has to outlive a remount of the actions.
const requestFocus = createRequestFocus();

export async function regenerateAvatar(workspace: number) {
  const body = await api<{ avatar_url: string }>(`/api/workspaces/${workspace}/my-avatar`, "POST");
  if (!isPeepPath(body.avatar_url)) throw new Error("Invalid avatar response");
  return body.avatar_url;
}

/** `file` is the normalised PNG from prepareAvatar. */
export async function uploadMyAvatar(workspace: number, file: File) {
  const base = `/api/workspaces/${workspace}`;
  const form = new FormData();
  form.set("file", file);
  const body = await api<{ avatar_url: string }>(`${base}/my-avatar`, "PUT", form);
  if (!privateAvatar(body.avatar_url, base)) throw new Error("Invalid avatar response");
  return body.avatar_url;
}

/**
 * An editor's own avatar actions: upload a photo, or get a new generated one.
 * Generating over a photo asks first.
 */
export function RegenerateAvatar({
  workspace,
  current,
  onChange,
}: {
  workspace: number;
  current: string | null;
  onChange: (url: string) => void;
}) {
  const router = useRouter();
  const action = useAction();
  const focusReturn = useFocusReturn();
  const [confirming, setConfirming] = useState(false);
  const [fileError, setFileError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const uploadButton = useRef<HTMLButtonElement>(null);
  const generateButton = useRef<HTMLButtonElement>(null);
  // Renders again when a request ends, including one started before a remount.
  useSyncExternalStore(requestFocus.subscribe, requestFocus.version, () => 0);
  useEffect(() => {
    if (action.busy || confirming) return;
    requestFocus.restore(document, workspace, { upload: uploadButton.current, generate: generateButton.current });
  });

  function saved(url: string) {
    onChange(url);
    // The sidebar reads the avatar on the server.
    router.refresh();
    return "Avatar updated.";
  }

  function regenerate() {
    setFileError("");
    requestFocus.start(document, workspace, "generate");
    void action.run(async () => {
      try {
        return saved(await regenerateAvatar(workspace));
      } finally {
        setConfirming(false);
        requestFocus.settle();
      }
    }, "Generating…");
  }

  function upload(file: File) {
    setFileError("");
    requestFocus.start(document, workspace, "upload");
    void action.run(async () => {
      try {
        let png: File;
        try {
          png = await prepareAvatar(file);
        } catch (error) {
          // action.run only shows API errors; these say what is wrong with the file.
          setFileError(error instanceof Error ? error.message : "Choose another image.");
          return;
        }
        return saved(await uploadMyAvatar(workspace, png));
      } finally {
        requestFocus.settle();
      }
    }, "Uploading…");
  }

  return (
    <div data-avatar-actions className="mt-2 flex flex-col items-start gap-1.5 text-sm">
      {confirming ? (
        <div role="group" aria-label="Replace photo" className="flex flex-wrap items-center gap-2">
          <span>Replace your photo with a generated avatar?</span>
          <Button size="sm" variant="destructive" disabled={action.busy} onClick={regenerate}>
            Replace photo
          </Button>
          <Button
            size="sm"
            variant="ghost"
            autoFocus
            disabled={action.busy}
            onClick={() => {
              focusReturn.cancel("avatar");
              setConfirming(false);
            }}
          >
            Keep photo
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            ref={input}
            type="file"
            accept={acceptedAvatars}
            aria-label="Choose your photo"
            className="hidden"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              // Let the same file be chosen again after a failure.
              event.currentTarget.value = "";
              if (file) upload(file);
            }}
          />
          <Button
            size="sm"
            variant="outline"
            ref={uploadButton}
            disabled={action.busy}
            onClick={() => input.current?.click()}
          >
            <Camera aria-hidden size={14} />
            {isPhoto(current) ? "Change photo" : "Upload photo"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            ref={(element) => {
              generateButton.current = element;
              focusReturn.trigger("avatar")(element);
            }}
            disabled={action.busy}
            onClick={() => {
              setFileError("");
              if (!isPhoto(current)) return regenerate();
              // Drop the last result, and let the confirmation place focus.
              action.clear();
              requestFocus.forget();
              setConfirming(true);
            }}
          >
            <RefreshCw aria-hidden size={14} />
            New avatar
          </Button>
        </div>
      )}
      {action.notice}
      {fileError && (
        <p role="alert" className="text-destructive">
          {fileError}
        </p>
      )}
    </div>
  );
}
