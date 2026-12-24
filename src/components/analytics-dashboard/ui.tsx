/* Copyright (c) 2026 ObsidianUI. Licensed under the MIT License (see ./LICENSE). */
"use client";

import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { NumberAnimation } from "./number-animation";

/** "3.4h" → "0.0h", "+12%" → "+0%": the resting shape the reels roll up from. */
const zeroed = (text: string) => text.replace(/\d+/g, "0");

export function initialsFromName(name: string): string {
  const letters = name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
  return letters || "V";
}

/**
 * Slot-machine number. Exposes the true target text immediately to screen readers
 * and SSR while rolling visual reels after `delay` ms once hydrated.
 */
export function Digits({
  value,
  delay = 0,
  className,
  format,
}: {
  value: string | number;
  delay?: number;
  className?: string;
  format?: (value: number) => string;
}) {
  const targetText =
    typeof value === "number" ? (format ? format(value) : value.toLocaleString("en-US")) : value;
  const [ready, setReady] = useState(delay <= 0);
  useEffect(() => {
    if (delay <= 0) return;
    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const wait = reduced ? 0 : delay;
    const timer = window.setTimeout(() => setReady(true), wait);
    return () => window.clearTimeout(timer);
  }, [delay]);
  const shown = ready ? value : typeof value === "number" ? 0 : zeroed(value);
  return (
    <span className={cn("inline-flex items-baseline", className)}>
      <span className="sr-only">{targetText}</span>
      <span aria-hidden="true">
        <NumberAnimation value={shown} format={format} align="end" className="slot-num" />
      </span>
    </span>
  );
}

export type SegOption<T extends string> = { id: T; label: ReactNode };

export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  className,
}: {
  label: string;
  options: readonly SegOption<T>[];
  value: T;
  onChange: (next: T) => void;
  className?: string;
}) {
  const index = Math.max(
    0,
    options.findIndex((o) => o.id === value),
  );

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const step =
      e.key === "ArrowRight" || e.key === "ArrowDown"
        ? 1
        : e.key === "ArrowLeft" || e.key === "ArrowUp"
          ? -1
          : 0;
    if (!step) return;
    e.preventDefault();
    const next = (index + step + options.length) % options.length;
    const option = options[next];
    if (!option) return;
    onChange(option.id);
    const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]");
    buttons[next]?.focus();
  }

  return (
    <div
      className={cn("seg", className)}
      role="radiogroup"
      aria-label={label}
      onKeyDown={onKeyDown}
      style={{ "--n": options.length, "--idx": index }}
    >
      <span className="seg-thumb" aria-hidden="true" />
      {options.map((o) => {
        const checked = o.id === value;
        return (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            className="seg-btn"
            onClick={() => onChange(o.id)}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function Sparkline({
  data,
  tone = "good",
  width = 132,
  height = 34,
}: {
  data: readonly number[];
  tone?: "good" | "bad";
  width?: number;
  height?: number;
}) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  if (data.length === 0) {
    return <span className="block h-[34px] w-full" aria-hidden="true" />;
  }
  const series = data.length === 1 ? [data[0] ?? 0, data[0] ?? 0] : data;
  const min = Math.min(...series);
  const max = Math.max(...series);
  const pts = series.map((v, i) => [
    (i / (series.length - 1)) * width,
    height - 3 - ((v - min) / (max - min || 1)) * (height - 8),
  ] as const);
  const first = pts[0];
  const last = pts[pts.length - 1];
  if (!first || !last) return null;

  // Quadratic smoothing through segment midpoints keeps the line soft without overshoot.
  let line = `M ${first[0].toFixed(1)} ${first[1].toFixed(1)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const curr = pts[i];
    const next = pts[i + 1];
    if (!curr || !next) continue;
    const mx = (curr[0] + next[0]) / 2;
    const my = (curr[1] + next[1]) / 2;
    line += ` Q ${curr[0].toFixed(1)} ${curr[1].toFixed(1)} ${mx.toFixed(1)} ${my.toFixed(1)}`;
  }
  line += ` T ${last[0].toFixed(1)} ${last[1].toFixed(1)}`;
  const area = `${line} L ${width} ${height} L 0 ${height} Z`;

  return (
    <svg
      className="spark"
      data-tone={tone}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={`g${id}`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor="currentColor" stopOpacity="0.28" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path className="spark-area" d={area} fill={`url(#g${id})`} />
      <path
        className="spark-line"
        d={line}
        pathLength={1}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        vectorEffect="non-scaling-stroke"
      />
      <circle className="spark-dot" cx={last[0]} cy={last[1]} r={2.6} fill="currentColor" />
    </svg>
  );
}

export function Switch({
  checked,
  onChange,
  labelledBy,
  describedBy,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  labelledBy: string;
  describedBy?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      className="switch"
      onClick={() => onChange(!checked)}
    >
      <span className="switch-thumb" />
    </button>
  );
}

export function Avatar({
  src,
  name,
  size,
  className,
}: {
  src?: string | null;
  name?: string;
  size: 22 | 26 | 32 | 36 | 40;
  className?: string;
}) {
  const initials = name ? initialsFromName(name) : "";
  return (
    <span
      className={cn(
        "relative inline-grid shrink-0 place-items-center overflow-hidden rounded-full bg-[#e9eef6] font-semibold text-[#1e3a8a] select-none",
        size === 22 && "size-[22px] text-[9.5px]",
        size === 26 && "size-[26px] text-[10px]",
        size === 32 && "size-8 text-[11.5px]",
        size === 36 && "size-9 text-xs",
        size === 40 && "size-10 text-xs",
        "outline-1 -outline-offset-1 outline-black/10",
        className,
      )}
      aria-hidden="true"
    >
      {initials}
      {src ? (
        // External HTTPS or workspace-scoped avatar endpoint.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className="absolute inset-0 size-full rounded-full object-cover"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      ) : null}
    </span>
  );
}

export function formatCount(n: number) {
  if (n < 1000) return String(n);
  const k = n / 1000;
  return `${k >= 10 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
}
