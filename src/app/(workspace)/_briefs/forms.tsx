import { NativeSelect } from "../_manage/native-select";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { api, Control, grid, selectClass, useAction } from "../_manage/shared";
import {
  actionBody,
  createBody,
  linkError,
  localTime,
  metadata,
  roles,
  submissionBody,
  type Action,
  type Brief,
  type Catalog,
} from "./model";

export function Options({ items }: { items: Record<string, string> }) {
  return Object.entries(items).map(([value, label]) => (
    <option key={value} value={value}>
      {label}
    </option>
  ));
}

export function EditorOptions({ editors }: Pick<Catalog, "editors">) {
  return editors.map((e) => (
    <option key={e.id} value={e.id}>
      {e.display_name} · {e.level === "intern" ? "Intern" : "Editor"}
      {!e.is_active && " (archived)"}
    </option>
  ));
}

export function ProductOptions({ products }: Pick<Catalog, "products">) {
  return products.map((p) => (
    <option key={p.id} value={p.id}>
      {p.name}
      {!p.is_active && " (archived)"}
    </option>
  ));
}

const area = "w-full rounded-lg border bg-background p-2 text-sm";
type SaveProps = {
  url: string;
  onSave: () => void;
  onClose: () => void;
} & ({ catalog: Catalog; brief?: never } | { brief: Brief; catalog?: never });

export function BriefForm({ url, catalog, brief, onSave, onClose }: SaveProps) {
  const action = useAction();
  const editors = catalog?.editors.filter((e) => e.is_active);
  const products = catalog?.products.filter((p) => p.is_active);
  if (catalog && (!editors?.length || !products?.length)) {
    return (
      <div className="flex flex-wrap items-center gap-3 text-sm">
        Add an active editor and product before assigning a submission.
        <Button variant="outline" onClick={onClose}>
          Close
        </Button>
      </div>
    );
  }
  return (
    <form
      method="post"
      onSubmit={(event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        void action.run(async () => {
          const payload = brief ? metadata(fields, brief) : createBody(fields);
          if (!Object.keys(payload).length) return "No changes to save.";
          await api(url, brief ? "PATCH" : "POST", payload);
          onSave();
        });
      }}
    >
      <fieldset disabled={action.busy} className="flex min-w-0 flex-col gap-4">
        {editors && products && (
          <div className={grid}>
            <Control label="Editor">
              <NativeSelect wrapperClassName="w-full" className={selectClass} required name="editor_id" defaultValue="">
                <option disabled value="">
                  Choose editor
                </option>
                <EditorOptions editors={editors} />
              </NativeSelect>
            </Control>
            <Control label="Product">
              <NativeSelect wrapperClassName="w-full" className={selectClass} required name="product_id" defaultValue="">
                <option disabled value="">
                  Choose product
                </option>
                <ProductOptions products={products} />
              </NativeSelect>
            </Control>
            <Control label="Role">
              <NativeSelect wrapperClassName="w-full" className={selectClass} required name="role">
                <Options items={roles} />
              </NativeSelect>
            </Control>
          </div>
        )}
        <Control
          name="title"
          label="Title"
          required
          pattern=".*\S.*"
          maxLength={200}
          defaultValue={brief?.title}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <Control
            name="brief_url"
            label="Reference link (optional)"
            placeholder="https://"
            inputMode="url"
            defaultValue={brief?.brief_url ?? ""}
            onChange={({ currentTarget: input }) =>
              input.setCustomValidity(input.value ? linkError(input.value) : "")
            }
          />
          <Control
            name="due_at"
            label="Due date (local time, optional)"
            type="datetime-local"
            defaultValue={localTime(brief?.due_at ?? "")}
          />
        </div>
        <Control label="Notes (optional)">
          <textarea
            className={area}
            name="notes"
            maxLength={5000}
            rows={3}
            defaultValue={brief?.notes ?? ""}
          />
        </Control>
        <div className="flex flex-wrap gap-2">
          <Button type="submit">{brief ? "Save changes" : "Create assignment"}</Button>
          <Button type="button" variant="outline" onClick={onClose}>
            Discard
          </Button>
        </div>
        {action.notice}
      </fieldset>
    </form>
  );
}

export function SubmitVideoForm({
  url,
  products,
  onSave,
  onClose,
}: {
  url: string;
  products: Catalog["products"];
  onSave: () => void;
  onClose: () => void;
}) {
  const action = useAction();
  const active = products.filter((p) => p.is_active);
  if (!active.length) {
    return (
      <div className="flex flex-wrap items-center gap-3 text-sm">
        There are no active products yet. Ask an admin to add one before you submit a video.
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
      </div>
    );
  }
  return (
    <form
      method="post"
      onSubmit={(event) => {
        event.preventDefault();
        const payload = submissionBody(new FormData(event.currentTarget));
        void action.run(async () => {
          await api(url, "POST", payload);
          onSave();
        });
      }}
    >
      <fieldset disabled={action.busy} className="flex min-w-0 flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Control label="Product">
            <NativeSelect wrapperClassName="w-full" className={selectClass} required name="product_id" defaultValue="">
              <option disabled value="">
                Choose product
              </option>
              <ProductOptions products={active} />
            </NativeSelect>
          </Control>
          <Control label="Role">
            <NativeSelect wrapperClassName="w-full" className={selectClass} required name="role">
              <Options items={roles} />
            </NativeSelect>
          </Control>
        </div>
        <Control name="title" label="Title" required pattern=".*\S.*" maxLength={200} />
        <Control
          name="drive_url"
          label="Google Drive link"
          required
          inputMode="url"
          placeholder="https://drive.google.com/…"
          onChange={({ currentTarget: input }) =>
            input.setCustomValidity(input.value ? linkError(input.value) : "")
          }
        />
        <Control label="Notes (optional)">
          <textarea className={area} name="notes" maxLength={5000} rows={3} />
        </Control>
        <div className="flex flex-wrap gap-2">
          <Button type="submit">Submit for review</Button>
          <Button type="button" variant="outline" onClick={onClose}>
            Discard
          </Button>
        </div>
        {action.notice}
      </fieldset>
    </form>
  );
}

const labels = {
  accept: "Accept / Start",
  submit: "Submit for Review",
  approve: "Approve",
  "request-revision": "Request revision",
  cancel: "Cancel submission",
};

export function Workflow({
  url,
  available,
  onSave,
  onEdit,
}: {
  url: string;
  available: Action[];
  onSave: () => void;
  onEdit: () => void;
}) {
  const action = useAction();
  const [mode, setMode] = useState<"cancel" | "request-revision" | null>(null);
  const buttons = mode ? [mode] : available;
  return (
    <form
      method="post"
      onSubmit={(event) => {
        event.preventDefault();
        const submitter =
          event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
        const step = available.find((a) => a === submitter?.getAttribute("value"));
        if (!step) return;
        if (!mode && (step === "cancel" || step === "request-revision")) {
          action.clear();
          setMode(step);
          return;
        }
        const payload = actionBody(step, new FormData(event.currentTarget));
        void action.run(async () => {
          await api(`${url}/${step}`, "POST", payload);
          onSave();
        });
      }}
    >
      <fieldset disabled={action.busy} className="flex min-w-0 flex-col gap-3">
        {available.includes("submit") && (
          <Control
            name="drive_url"
            label="Google Drive link"
            required
            inputMode="url"
            placeholder="https://drive.google.com/…"
            onChange={({ currentTarget: input }) =>
              input.setCustomValidity(input.value ? linkError(input.value) : "")
            }
          />
        )}
        {mode === "request-revision" && (
          <Control label="Revision feedback (optional)">
            <textarea className={area} name="feedback" maxLength={5000} rows={3} />
          </Control>
        )}
        {mode === "cancel" && <p>Cancel this submission? It can’t be reopened.</p>}
        <div className="flex flex-wrap gap-2">
          {buttons.map((step) => (
            <Button
              type="submit"
              key={step}
              value={step}
              variant={
                step === "cancel"
                  ? "destructive"
                  : step === "request-revision" && !mode
                    ? "outline"
                    : "default"
              }
            >
              {mode === "cancel" ? "Confirm cancellation" : mode ? "Send feedback" : labels[step]}
            </Button>
          ))}
          {mode ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                action.clear();
                setMode(null);
              }}
            >
              Back
            </Button>
          ) : (
            available.includes("cancel") && (
              <Button type="button" variant="outline" onClick={onEdit}>
                Edit details
              </Button>
            )
          )}
        </div>
        {action.notice}
      </fieldset>
    </form>
  );
}
