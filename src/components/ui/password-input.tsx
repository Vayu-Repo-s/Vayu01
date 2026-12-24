"use client";

import * as React from "react";
import { cn } from "cn";
import { Eye, EyeOff } from "lucide-react";
import { Input } from "@/components/ui/input";

type PasswordInputProps = Omit<React.ComponentProps<"input">, "type"> & {
  showLabel?: string;
  hideLabel?: string;
};

function PasswordInput({
  className,
  disabled,
  id,
  ref,
  showLabel = "Show password",
  hideLabel = "Hide password",
  autoCapitalize = "none",
  spellCheck = false,
  ...props
}: PasswordInputProps) {
  const [visible, setVisible] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement | null>(null);

  React.useLayoutEffect(() => {
    const form = inputRef.current?.form;
    const hide = () => setVisible(false);
    form?.addEventListener("submit", hide);
    return () => {
      form?.removeEventListener("submit", hide);
      setVisible(false);
    };
  }, []);

  function setInputRef(node: HTMLInputElement | null) {
    inputRef.current = node;
    if (typeof ref === "function") {
      return ref(node);
    }
    if (ref) {
      ref.current = node;
    }
  }

  return (
    <div className="relative">
      <Input
        {...props}
        ref={setInputRef}
        id={id}
        type={visible ? "text" : "password"}
        disabled={disabled}
        autoCapitalize={autoCapitalize}
        spellCheck={spellCheck}
        // `!` beats unlayered padding-inline in access.module.css.
        className={cn("pr-10! [&::-ms-reveal]:hidden", className)}
      />
      <button
        type="button"
        disabled={disabled}
        aria-label={visible ? hideLabel : showLabel}
        aria-controls={id}
        onClick={() => setVisible((prev) => !prev)}
        className="absolute inset-y-0 right-0 flex w-9 cursor-pointer items-center justify-center rounded-r-lg text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50"
      >
        {visible ? (
          <EyeOff aria-hidden="true" className="size-4" />
        ) : (
          <Eye aria-hidden="true" className="size-4" />
        )}
      </button>
    </div>
  );
}

export { PasswordInput };
