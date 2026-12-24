import { expect, it, vi } from "vitest";
import { createRequestFocus } from "./request-focus";

function setup() {
  const listeners = new Map<string, (event: { target?: unknown; key?: string }) => void>();
  const body = {};
  const doc = {
    activeElement: body as unknown,
    body,
    addEventListener: (type: string, listener: (event: { target?: unknown; key?: string }) => void) =>
      void listeners.set(type, listener),
    removeEventListener: (type: string) => void listeners.delete(type),
  };
  const buttons = {
    upload: { disabled: false, focus: vi.fn() },
    generate: { disabled: false, focus: vi.fn() },
  };
  const focus = createRequestFocus();
  const send = (type: string, event: { target?: unknown; key?: string } = {}) => listeners.get(type)?.(event);
  return { focus, doc, buttons, listeners, send };
}
const outside = { closest: () => null };
const inside = { closest: () => ({}) };

it("returns focus to the chosen button once the request ends, even after a remount", () => {
  const { focus, doc, buttons } = setup();
  const notify = vi.fn();
  focus.subscribe(notify);
  focus.start(doc, 14, "upload");
  focus.restore(doc, 14, buttons);
  expect(buttons.upload.focus).not.toHaveBeenCalled();
  focus.settle();
  expect(notify).toHaveBeenCalledOnce();
  focus.restore(doc, 14, buttons);
  expect(buttons.upload.focus).toHaveBeenCalledOnce();
  const remounted = { ...buttons, upload: { disabled: false, focus: vi.fn() } };
  focus.restore(doc, 14, remounted);
  expect(remounted.upload.focus).toHaveBeenCalledOnce();
  expect(buttons.generate.focus).not.toHaveBeenCalled();
});

it("waits for an enabled button in the same workspace and leaves other focus alone", () => {
  const { focus, doc, buttons } = setup();
  focus.start(doc, 14, "generate");
  focus.settle();
  buttons.generate.disabled = true;
  focus.restore(doc, 14, buttons);
  buttons.generate.disabled = false;
  focus.restore(doc, 15, buttons);
  doc.activeElement = outside;
  focus.restore(doc, 14, buttons);
  expect(buttons.generate.focus).not.toHaveBeenCalled();
});

it.each([
  ["focusin", { target: outside }],
  ["keydown", { key: "Tab" }],
  ["pointerdown", {}],
])("gives up when the user moves (%s)", (type, event) => {
  const { focus, doc, buttons, listeners, send } = setup();
  focus.start(doc, 14, "generate");
  send(type, event);
  focus.settle();
  focus.restore(doc, 14, buttons);
  expect(buttons.generate.focus).not.toHaveBeenCalled();
  expect(listeners.size).toBe(0);
});

it("ignores focus on the avatar actions themselves and other keys", () => {
  const { focus, doc, buttons, send } = setup();
  focus.start(doc, 14, "generate");
  send("focusin", { target: inside });
  send("keydown", { key: "Enter" });
  focus.settle();
  focus.restore(doc, 14, buttons);
  expect(buttons.generate.focus).toHaveBeenCalledOnce();
});
