import "server-only";
import { z } from "zod";
import { SyncUserError } from "./errors";

const metaEnvSchema = z.object({
  META_GRAPH_VERSION: z
    .string()
    .regex(/^v\d+\.\d+$/, "META_GRAPH_VERSION must look like v27.0")
    .default("v27.0"),
  /** Optional: when set, every call carries appsecret_proof. */
  META_APP_SECRET: z.string().min(1).optional(),
});

export type MetaEnv = z.infer<typeof metaEnvSchema>;

export function getMetaEnv(): MetaEnv {
  const result = metaEnvSchema.safeParse({
    META_GRAPH_VERSION: process.env.META_GRAPH_VERSION || undefined,
    META_APP_SECRET: process.env.META_APP_SECRET || undefined,
  });
  if (!result.success) {
    throw new SyncUserError(`Invalid Meta configuration: ${result.error.issues.map((i) => i.message).join("; ")}`);
  }
  return result.data;
}
