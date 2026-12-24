"use client";

import { useEffect } from "react";
import { captureBrowserException } from "@/instrumentation-client";

export default function GlobalError({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  useEffect(() => {
    const route = typeof window !== "undefined" ? window.location.pathname : undefined;
    captureBrowserException(error, { code: "browser_global_error", route });
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "24px",
          backgroundColor: "#f9efe3",
          color: "#1a1715",
          fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif",
        }}
      >
        <title>Something went wrong · Vayu</title>
        <main
          role="alert"
          style={{
            width: "100%",
            maxWidth: "420px",
            borderRadius: "16px",
            border: "1px solid #e5d6c5",
            backgroundColor: "#fffaf4",
            padding: "28px",
            boxShadow: "0 1px 2px rgba(26, 23, 21, 0.05)",
          }}
        >
          <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 600, lineHeight: 1.3 }}>
            Something went wrong
          </h1>
          <p style={{ margin: "10px 0 20px", fontSize: "14px", lineHeight: 1.5, color: "#6b5e54" }}>
            An unexpected error interrupted this page. Try again to reload your view.
          </p>
          <button
            type="button"
            onClick={() => retry()}
            style={{
              height: "36px",
              padding: "0 16px",
              borderRadius: "8px",
              border: "none",
              backgroundColor: "#f8532e",
              color: "#ffffff",
              fontSize: "14px",
              fontWeight: 500,
              cursor: "pointer",
            }}
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
