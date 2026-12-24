import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  visible: false,
  inputRef: { current: null as HTMLInputElement | null },
  effect: undefined as undefined | (() => void | (() => void)),
  setVisible: vi.fn((update: boolean | ((prev: boolean) => boolean)) => {
    state.visible = typeof update === "function" ? update(state.visible) : update;
  }),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: () => [state.visible, state.setVisible],
    useRef: () => state.inputRef,
    useLayoutEffect: (effect: () => void | (() => void)) => {
      state.effect = effect;
    },
  };
});

import { PasswordInput } from "./password-input";

type RenderedPasswordParts = {
  input: ReactElement<{
    type: string;
    className: string;
    ref?: (node: HTMLInputElement | null) => void;
  }>;
  button: ReactElement<{
    type: string;
    disabled?: boolean;
    "aria-label": string;
    "aria-pressed"?: boolean;
    "aria-controls"?: string;
    onClick: () => void;
  }>;
};

function renderParts(props: Parameters<typeof PasswordInput>[0]): RenderedPasswordParts {
  const tree = PasswordInput(props) as ReactElement<{
    children: [RenderedPasswordParts["input"], RenderedPasswordParts["button"]];
  }>;
  const [input, button] = tree.props.children;
  return { input, button };
}

beforeEach(() => {
  state.visible = false;
  state.inputRef.current = null;
  state.effect = undefined;
  state.setVisible.mockClear();
});

describe("PasswordInput", () => {
  it("hides the password by default with an accessible non-submit toggle and clearing padding", () => {
    const html = renderToStaticMarkup(
      createElement(PasswordInput, { id: "password", name: "password", required: true }),
    );
    expect(html).toContain('type="password"');
    expect(html).toContain('id="password"');
    expect(html).toContain('name="password"');
    expect(html).toContain('autoCapitalize="none"');
    expect(html).toContain('spellCheck="false"');
    expect(html).toContain("pr-10!");
    expect(html).toContain("[&amp;::-ms-reveal]:hidden");
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="Show password"');
    expect(html).not.toContain("aria-pressed");
    expect(html).toContain('aria-controls="password"');
  });

  it("shows plain text and updates toggle label without aria-pressed when visible", () => {
    state.visible = true;
    const html = renderToStaticMarkup(
      createElement(PasswordInput, {
        id: "reset-password",
        name: "password",
        showLabel: "Show new password",
        hideLabel: "Hide new password",
      }),
    );
    expect(html).toContain('type="text"');
    expect(html).toContain('aria-label="Hide new password"');
    expect(html).not.toContain("aria-pressed");
    expect(html).toContain('aria-controls="reset-password"');
  });

  it("disables the toggle button when the input is disabled", () => {
    const html = renderToStaticMarkup(
      createElement(PasswordInput, { id: "password", disabled: true }),
    );
    expect(html).toMatch(/<button[^>]*disabled/);
  });

  it("toggles visibility on button click and omits aria-pressed", () => {
    const props = {
      id: "password",
      showLabel: "Show password",
      hideLabel: "Hide password",
    };

    let parts = renderParts(props);
    expect(parts.input.props.type).toBe("password");
    expect(parts.button.props["aria-label"]).toBe("Show password");
    expect(parts.button.props["aria-pressed"]).toBeUndefined();

    parts.button.props.onClick();
    parts = renderParts(props);
    expect(parts.input.props.type).toBe("text");
    expect(parts.button.props["aria-label"]).toBe("Hide password");
    expect(parts.button.props["aria-pressed"]).toBeUndefined();

    parts.button.props.onClick();
    parts = renderParts(props);
    expect(parts.input.props.type).toBe("password");
    expect(parts.button.props["aria-label"]).toBe("Show password");
  });

  it("resets visibility on owning form submit and on useLayoutEffect cleanup (Activity hide/unmount)", () => {
    const listeners = new Map<string, EventListener>();
    const form = {
      addEventListener: vi.fn((type: string, listener: EventListener) => {
        listeners.set(type, listener);
      }),
      removeEventListener: vi.fn((type: string, listener: EventListener) => {
        if (listeners.get(type) === listener) listeners.delete(type);
      }),
    };
    const fakeInput = { form } as unknown as HTMLInputElement;
    const forwardedRef = vi.fn();

    let parts = renderParts({ id: "password", ref: forwardedRef });
    parts.input.props.ref?.(fakeInput);
    expect(forwardedRef).toHaveBeenCalledWith(fakeInput);
    expect(state.inputRef.current).toBe(fakeInput);

    const cleanup = state.effect?.();
    const submitListener = listeners.get("submit");
    expect(form.addEventListener).toHaveBeenCalledWith("submit", submitListener);
    expect(typeof submitListener).toBe("function");

    // Reveal, then submit the owning form -> must hide again.
    parts.button.props.onClick();
    parts = renderParts({ id: "password", ref: forwardedRef });
    expect(parts.input.props.type).toBe("text");

    submitListener?.(new Event("submit"));
    parts = renderParts({ id: "password", ref: forwardedRef });
    expect(parts.input.props.type).toBe("password");
    expect(parts.button.props["aria-label"]).toBe("Show password");

    // Reveal again, then run layout effect cleanup (Activity hide/unmount) -> removes listener and hides.
    parts.button.props.onClick();
    parts = renderParts({ id: "password", ref: forwardedRef });
    expect(parts.input.props.type).toBe("text");

    if (typeof cleanup === "function") cleanup();
    expect(form.removeEventListener).toHaveBeenCalledWith("submit", submitListener);
    expect(listeners.size).toBe(0);
    parts = renderParts({ id: "password", ref: forwardedRef });
    expect(parts.input.props.type).toBe("password");
    expect(parts.button.props["aria-label"]).toBe("Show password");
  });

  it("forwards object refs safely", () => {
    const objectRef = { current: null as HTMLInputElement | null };
    const fakeInput = { form: null } as unknown as HTMLInputElement;
    const parts = renderParts({ id: "password", ref: objectRef });
    parts.input.props.ref?.(fakeInput);
    expect(objectRef.current).toBe(fakeInput);
    expect(state.inputRef.current).toBe(fakeInput);
  });
});
