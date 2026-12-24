import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { EMAIL_LINK_PATHS } from "./email-link";

const mail = z.object({ subject: z.string().min(1), content_path: z.string() });
const configSchema = z.object({
  auth: z.object({
    minimum_password_length: z.literal(8),
    email: z.object({
      enable_confirmations: z.literal(true),
      require_current_password: z.literal(true),
      smtp: z.undefined().optional(),
      template: z.object({ confirmation: mail, recovery: mail }),
      notification: z.object({ password_changed: mail.extend({ enabled: z.literal(true) }) }),
    }),
  }),
});

const parsed = ts.parseConfigFileTextToJson("config.jsonc", readFileSync("supabase/config.jsonc", "utf8"));
const { email } = configSchema.parse(parsed.config).auth;
const files = [email.template.confirmation, email.template.recovery, email.notification.password_changed];
const read = (path: string) => readFileSync(path, "utf8");

describe("Supabase auth emails", () => {
  it.each(files)("$content_path is self-contained and accessible", ({ content_path }) => {
    const html = read(content_path);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('name="viewport"');
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html.match(/<table/g)?.length).toBe(html.match(/<table role="presentation"/g)?.length);
    // No images, remote assets, scripts or trackers, and no user-editable metadata.
    expect(html).not.toMatch(/<img|<script|<link|<style|https?:|url\(|\.Data/i);
  });

  it.each([
    ["signup", email.template.confirmation.content_path],
    ["recovery", email.template.recovery.content_path],
  ] as const)("%s links carry the token in the fragment only", (type, path) => {
    const hrefs = [...read(path).matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
    expect(hrefs).toHaveLength(2);
    for (const href of hrefs)
      expect(href).toBe(
        `{{ .SiteURL }}${EMAIL_LINK_PATHS[type]}#token_hash={{ .TokenHash }}&amp;type=${type}&amp;next={{ .RedirectTo }}`,
      );
    expect(read(path)).not.toMatch(/ConfirmationURL|\.Token\s/);
  });

  it("the password-changed notice has no link to imitate", () => {
    expect(read(email.notification.password_changed.content_path)).not.toContain("href");
  });

  it("no GET handler can use up a proof", () => {
    for (const path of Object.values(EMAIL_LINK_PATHS)) expect(existsSync(`src/app${path}/route.ts`)).toBe(false);
  });
});
